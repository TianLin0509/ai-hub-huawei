'use strict';
// 用 CodeAgent 自带的 serve 后台服务读账号的模型清单和额度（2026-10-30 用户：比开 CodeAgent 读 /model 屏幕更准更快）。
//
// 公司真机实测（Q-1030-02 / Q-1030-03，CodeAgent 1.2615.02.03）：
// - 参数只认 --host / --port / --token / --config-dir；token 由调用方给，接口都要 `Authorization: Bearer <token>`（不带一律 401）。
// - 已在跑的 PTY 会话自带 serve 用的是它自己的 token，外部拿不到，不复用；Hub 自己起的共享 serve（codeagent-serve-host）token 在手，直接借用。
// - 临时起一个约 2.7 秒就绪，进程树约 470–550 MB（一个 serve 常驻要占这么多，所以用完就关，不常驻）。
// - 没有可用的关闭接口（/api/v1/server/shutdown 是 404），用完按进程树结束；万一 bun 打包的进程脱离父进程，再按端口结束。
// - 模型清单和账号额度：GET /api/v2/config/providers；单个模型的分钟 / 小时 / 天配额：GET /api/v2/model/<模型>/quota。
// 失败一律返回 { ok:false, error }，调用方回落到读 /model 屏幕（core/codeagent-model-probe.js）。
const { spawn, execFile, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const HEALTH_PATH = '/api/v1/global/health';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

// 只连本机回环地址：http 模块不走系统代理，公司代理拦不到。
function request(port, token, pathname, { timeoutMs = 8000, method = 'GET' } = {}) {
  return new Promise(resolve => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, timeout: timeoutMs,
      headers: token ? { Authorization: `Bearer ${token}` } : {} }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', error => resolve({ status: 0, error: error.message }));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', error => resolve({ status: 0, error: error.message }));
    req.end();
  });
}

// 公司真机（Q-1030-03 第 3 轮）：健康检查通过后紧接着的第一个请求偶尔连不上（返回空），隔一会儿再请求就好；
// 连接层失败（没有状态码）重试两次，有状态码的（401、404 等）照实返回。
async function getJson(port, token, pathname, { retries = 2, retryDelayMs = 800, ...options } = {}) {
  let res = await request(port, token, pathname, options);
  for (let attempt = 0; attempt < retries && !res.status; attempt += 1) {
    await new Promise(r => setTimeout(r, retryDelayMs));
    res = await request(port, token, pathname, options);
  }
  if (res.status !== 200) return { ok: false, status: res.status, error: res.error || `HTTP ${res.status}` };
  try { return { ok: true, data: JSON.parse(res.body) }; } catch { return { ok: false, status: res.status, error: '返回的不是 JSON' }; }
}

function run(file, args, { env } = {}) {
  return new Promise(resolve => execFile(file, args, { windowsHide: true, timeout: 10000, ...(env ? { env } : {}) }, (error, stdout) => resolve({ error, stdout: String(stdout || '') })));
}
// 按 token 查 serve 用的 PowerShell：固定 Windows 自带的 powershell.exe 和干净环境（core/windows-powershell.js），隐藏窗口。
function psQuery(runner, query) {
  const ps = require('./windows-powershell');
  return runner(ps.windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', query], { env: ps.windowsPowerShellEnv() });
}

// 这时不再加长等待（退出路径不能一直卡着），另起一个后台 PowerShell 接着做：Windows 上它不随 Hub 退出。
// 不用 taskkill /T：按树结束但跳过 Office／WPS 子树（AI 在 serve 里打开的 PowerPoint，core/office-safe-kill.js）。
function killInBackground(pid) {
  require('./office-safe-kill').killTreeSparingOfficeInBackground(pid);
}
const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function killTree(pid, { runner = run, background = killInBackground } = {}) {
  if (!pid) return;
  if (process.platform === 'win32') {
    // AI 在 serve 里打开的 PowerPoint 是 serve 的子孙：Office／WPS 在跑时跳过它们（core/office-safe-kill.js）。
    if (runner === run) {
      const spared = await require('./office-safe-kill').killTreeSparingOffice(pid);
      if (spared === true) return;
      if (spared === false) { console.warn(`[codeagent-serve] 跳过 Office 结束进程树 ${pid} 没成功，后台再试一次`); background(pid); return; }
    }
    const { error } = await runner('taskkill', ['/T', '/F', '/PID', String(pid)]);
    if (error?.killed) background(pid);
  } else { try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ } }
}

// 按启动时的随机 token 精确找 serve（命令行里带 --token <token>）：没按时就绪时外层 cmd 已断开、serve 还没监听端口，
// 进程树和端口两路都找不到它，Hub 退出后它带着约 400 MB 常驻（2026-11-28 黄区真机 1/4 次）。token 每次随机，不会误伤别的进程。
// 只认 Hub 拉起的回环 serve（命令行里固定有 serve --host 127.0.0.1 和 64 位随机 token，复审 P1-1）。
const SERVE_TOKEN = /^[a-f0-9]{64}$/i;
const serveTokenFilter = token => `CommandLine LIKE '%serve --host 127.0.0.1%' AND CommandLine LIKE '%--token ${token}%' AND Name <> 'powershell.exe'`;
// strict：查询本身出错（超时、PowerShell 起不来）时抛出，调用方据此不撤登记（C4 r5）；
// 结束后进程还活着（结束失败、转到后台还没结束完）也抛出（m18 审查 P1-2）。
async function killByToken(token, { runner = run, kill = killTree, strict = false, alive = pidAlive } = {}) {
  if (process.platform !== 'win32' || !SERVE_TOKEN.test(String(token || ''))) return [];
  const query = `Get-CimInstance Win32_Process -Filter "${serveTokenFilter(token)}" -ErrorAction Stop | ForEach-Object { $_.ProcessId }`;
  const { stdout, error } = await psQuery(runner, query);
  if (strict && error) throw new Error('按 token 查询 serve 失败：' + (error.message || error));
  const pids = String(stdout || '').split(/\s+/).map(Number).filter(pid => Number.isInteger(pid) && pid > 0);
  for (const pid of pids) await kill(pid, { runner });
  if (strict) {
    const left = pids.filter(pid => alive(pid));
    if (left.length) throw new Error('按 token 结束 serve 后进程还在：' + left.join(','));
  }
  return pids;
}
// 这些 token 里还有 serve 在跑的（启动清扫后确认用，codeagent-serve-registry confirmSwept）：只查不结束。
// 查询出错返回 null（调用方一条都不撤登记）。
async function liveTokens(tokens, { runner = run } = {}) {
  const list = [...new Set((tokens || []).map(String).filter(t => SERVE_TOKEN.test(t)))];
  if (process.platform !== 'win32') return null;
  if (!list.length) return new Set();
  const query = `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%serve --host 127.0.0.1%' AND Name <> 'powershell.exe'" -ErrorAction Stop | ForEach-Object { [string]$_.CommandLine }`;
  const { stdout, error } = await psQuery(runner, query);
  if (error) return null;
  const text = String(stdout || '');
  return new Set(list.filter(t => text.includes('--token ' + t)));
}
// Hub 退出路径用：不等结果，另起一个后台 PowerShell 按 token 查到就结束（它不随 Hub 退出）。
// 共享 serve 的外层 cmd 先断开时，进程树和端口两路都可能落空，退出后 serve 带着约 500 MB 常驻（2026-11-28 黄区 Lite）。
function killByTokenInBackground(token, { spawnImpl = spawn } = {}) {
  if (process.platform !== 'win32' || !SERVE_TOKEN.test(String(token || ''))) return false;
  return killByTokensInBackground([token], { spawnImpl });
}
// 按 token 找 serve 的 PowerShell 表达式（只认回环 serve），输出进程号。
function tokenRootsExpr(list) {
  return list.length === 1
    ? `Get-CimInstance Win32_Process -Filter "${serveTokenFilter(list[0])}" | ForEach-Object { $_.ProcessId }`
    : `Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%serve --host 127.0.0.1%' AND Name <> 'powershell.exe'" | Where-Object { $hc = [string]$_.CommandLine; @(${list.map(t => `'${t}'`).join(',')}) | Where-Object { $hc.Contains('--token ' + $_) } } | ForEach-Object { $_.ProcessId }`;
}
// Hub 退出时同步按 token 结束（C4 r3，F1 真机：干活的 serve 脱离了启动壳的进程树，按进程树结束碰不到，
// 后台补刀又被 Hub 进程退出打断）。一次 PowerShell 结束全部，结束后再查一遍，返回还在的 token；查不成返回 null。
// C4 r4（复审 c97340e5）：
// - 结束子孙复用 office-safe-kill 的 treeKillStatements：孩子出生不早于父进程（防进程号复用）、结束前用 Get-Process 再核出生时间和映像名、放过 Office／WPS；
// - 整机进程查询报错或返回空（正常情况至少有本 PowerShell 和系统进程）→ 非 0 退出 → 返回 null，调用方一条登记都不撤，留给下次启动清扫；
// - 没有带这些 token 的 serve → 直接退出，不白等；排除本 PowerShell 自己。
function killByTokensSync(tokens, { exec = execFileSync, timeoutMs = 10000 } = {}) {
  const list = [...new Set((tokens || []).map(String).filter(t => SERVE_TOKEN.test(t)))];
  if (process.platform !== 'win32' || !list.length) return [];
  const toks = list.map(t => `'${t}'`).join(',');
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$htoks = @(${toks})`,
    'try { $hall = @(Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine,CreationDate -ErrorAction Stop) } catch { exit 1 }',
    'if ($hall.Count -eq 0) { exit 1 }',
    "$hroots = @($hall | Where-Object { $hc = [string]$_.CommandLine; [int]$_.ProcessId -ne $PID -and $_.Name -ne 'powershell.exe' -and $hc.Contains('serve --host 127.0.0.1') -and @($htoks | Where-Object { $hc.Contains('--token ' + $_) }).Count -gt 0 })",
    'if ($hroots.Count -eq 0) { exit 0 }',
    '$hids = @($hroots | ForEach-Object { [int]$_.ProcessId })',
    ...require('./office-safe-kill').treeKillStatements('$hids'),
    'Start-Sleep -Milliseconds 300',
    // 还在的根：按快照里的出生时间认（±1 秒），进程号已被别的进程复用不算还在。
    "foreach ($hr in $hroots) { $hg = Get-Process -Id ([int]$hr.ProcessId); if ($hg -and (-not $hr.CreationDate -or [math]::Abs(($hg.StartTime - $hr.CreationDate).TotalMilliseconds) -le 1000)) { $hc = [string]$hr.CommandLine; foreach ($ht in $htoks) { if ($hc.Contains('--token ' + $ht)) { 'LEFT ' + $ht } } } }",
    'exit 0',
  ].join('\n');
  try {
    const ps = require('./windows-powershell');
    const out = exec(ps.windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: ps.windowsPowerShellEnv() });
    return [...new Set(String(out || '').split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('LEFT ')).map(l => l.slice(5)))];
  } catch { return null; }
}
// 一次后台 PowerShell 结束多个 token 的 serve 树（启动清扫用，不再每条起一个，复审 P1-1）。
function killByTokensInBackground(tokens, { spawnImpl = spawn } = {}) {
  const list = [...new Set((tokens || []).map(String).filter(t => SERVE_TOKEN.test(t)))];
  if (process.platform !== 'win32' || !list.length) return false;
  const roots = tokenRootsExpr(list);
  // 按树结束，但跳过 Office／WPS 子树（AI 在 serve 里打开的 PowerPoint，core/office-safe-kill.js）。
  const script = require('./office-safe-kill').treeKillStatements(roots).join('; ');
  try { spawnImpl(require('./windows-powershell').windowsPowerShellPath(), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], { windowsHide: true, stdio: 'ignore', detached: false }).unref(); return true; } catch { return false; }
}

async function portOwner(port) {
  if (process.platform !== 'win32') return null;
  const { stdout } = await run('netstat', ['-ano', '-p', 'TCP']);
  const line = stdout.split(/\r?\n/).find(l => new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'i').test(l));
  const pid = line && Number(line.trim().split(/\s+/).pop());
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

// keepHubIdentity：卡片成员专用的 serve（每成员一个，core/member-card-serve.js）保留本成员的 Hub 身份变量，
// 工具里跑的 hub-team / hub 就像终端成员一样认人；共享 serve 照旧去掉，不让它冒充某个 Hub 会话（同 codeagent-model-probe.js）。
function serveEnv(env, { configDirEnv, configDir, keepHubIdentity = false }) {
  const childEnv = { ...env };
  require('./codeagent-launch-env').applyAccountEnv(childEnv, { configDirEnv, configDir });
  // 共享 serve 由第一个结构化会话的环境拉起，它的组队令牌也要清掉，否则同账号其他会话的命令都顶着它的令牌（2026-12-06）。
  for (const key of Object.keys(childEnv)) {
    if (/^CODEAGENT_HUB_/.test(key) || (!keepHubIdentity && /^CLAUDE_HUB_(?:SESSION_ID|PORT|TOKEN|TEAM_TOKEN|HOOK_AUTH|TEAM_AUTH)$/.test(key))) delete childEnv[key];
  }
  if (!keepHubIdentity) require('./project-mcp-neutral').stripHoisted(childEnv);
  applyFastShellEnv(childEnv);
  return childEnv;
}

// 卡片 CodeAgent 每条命令提速（2026-12-13 黄区 1.2616.01 五轮实测定因）：CodeAgent 会话第一次执行命令时用登录式 Git Bash
// 抓一份 shell 快照，之后每条命令执行前都先 source 它。登录式 Git Bash 会加载 Git 自带的命令补全与提示符（51 个函数），
// 快照把每个函数写成「eval $(echo … | base64 -d)」，Windows 上每还原一个函数就起 2 个进程，source 一次约 2.5 秒。
// Git 自带的 /etc/profile.d/git-prompt.sh 认 WINELOADERNOEXEC：设了就不跑 git、不加载补全，快照里只剩 2 个函数（48,991 → 2,337 字节）。
// 实测每条命令 5.1～5.3 秒 → 2.3～2.9 秒，首条 9.6 → 3.9 秒；补全和提示符只在人手动敲命令时有用，模型执行命令用不上。
// 只加在 serve（卡片：精简、标准）环境里，原生终端不动；用户自己设了这个变量就不碰；AI_HUB_CODEAGENT_FAST_SHELL=0 关掉。
function applyFastShellEnv(childEnv, { platform = process.platform } = {}) {
  const off = Object.keys(childEnv).some(key => key.toUpperCase() === 'AI_HUB_CODEAGENT_FAST_SHELL' && childEnv[key] === '0');
  if (platform !== 'win32' || process.env.AI_HUB_CODEAGENT_FAST_SHELL === '0' || off) return childEnv;
  // Windows 的环境变量名不分大小写：用户设过任何大小写的写法都算设过，不再补一个（Codex 复核 P2）。
  if (!Object.keys(childEnv).some(key => key.toUpperCase() === 'WINELOADERNOEXEC')) childEnv.WINELOADERNOEXEC = '1';
  return childEnv;
}

// settingsFile：启动时叠加的设置文件（--settings；serve 帮助里不列但认，真机 12-05 核实 permissions.deny 生效）。
// 共享 serve 认不认 --disabled-mcp-servers（任务 D，2026-12-11）：黄区 1.2616.01 实测认（/api/v2/mcp 里对应项 status=disabled）；
// 同一版 serve 不认 --strict-mcp-config、--mcp-config（Unknown serve option，直接起不来），所以卡片只能用禁用名单这一个参数。
// 绿区 1.2615.02.05 实测（12-11 04:4x）不认（Unknown serve option，serve 直接退出），所以门槛保持 1.2616。
const SERVE_DISABLED_MCP_MIN_VERSION = [1, 2616];
function serveDisabledMcpVersionOk(version, min = SERVE_DISABLED_MCP_MIN_VERSION) {
  const m = /^(\d+)\.(\d+)/.exec(String(version || '').trim());
  if (!m) return false; // 版本读不出来：按不认处理（保持原样启动）
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > min[0] || (major === min[0] && minor >= min[1]);
}
async function serveDisabledMcpSupported(command, { versionOf = cmd => require('./codeagent-version-probe').codeagentVersion(cmd) } = {}) {
  try { return serveDisabledMcpVersionOk(await versionOf(command)); } catch { return false; }
}

// captureOutput：临时 serve 收输出（stdout、stderr 都接管道，由调用方读尾部），起不来时能把它自己的报错带给用户（#132）。
// 常驻 serve（codeagent-serve-host）不传，照旧 stdio:'ignore'。
function spawnServe({ command, port, token, configDir, cwd, env, settingsFile = '', disabledMcp = [], captureOutput = false }) {
  // 直接跑 codeagentcli.exe 时按官方入口壳补证书与代理（走壳时壳自己设）。
  if (env) { env = { ...env }; require('./codeagent-launch-env').applyDirectCliEnv(env, command); }
  const head = /^[A-Za-z0-9_.-]+$/.test(command) ? command : `"${path.normalize(String(command).replace(/"/g, ''))}"`;
  const mcpOff = (Array.isArray(disabledMcp) ? disabledMcp : []).filter(name => typeof name === 'string' && /^[\w.@:][\w.@:-]{0,119}$/.test(name));
  // 名单加双引号：.cmd 包装按 %1..%9 取参时，不加引号的逗号会把一个值拆成几个参数（同 --config-dir、--settings）。
  const extra = (settingsFile ? ` --settings "${String(settingsFile).replace(/"/g, '')}"` : '')
    + (mcpOff.length ? ` --disabled-mcp-servers "${mcpOff.join(',')}"` : '');
  const args = `serve --host 127.0.0.1 --port ${port} --token ${token} --config-dir "${String(configDir).replace(/"/g, '')}"${extra}`;
  // 走 cmd 的 call：codeagent.cmd / .bat 包装会设证书和代理（和手动敲 codeagent serve 一致）。windowsHide：不弹任何窗口。
  const stdio = captureOutput ? ['ignore', 'pipe', 'pipe'] : 'ignore';
  if (process.platform === 'win32') {
    return spawn('cmd.exe', ['/d', '/s', '/c', `"call ${head} ${args}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio });
  }
  return spawn('/bin/sh', ['-c', `${head} ${args}`], { cwd, env, windowsHide: true, stdio, detached: false });
}

// serve 输出尾部（#132）：只留最后约 2 KB，一直读空管道免得子进程写满阻塞；reason() 给出去颜色码后的最后几行（≤300 字）。
// 复审遗留：报错原文会随反馈、截图外传，本次的临时 token 和 Bearer / --token / token= 后面的凭据先换成「[已隐去]」；
// close() 在收尾时关掉两条管道（脱离的孙进程继承了管道也不会一直挂着句柄）。
const OUTPUT_TAIL_BYTES = 2048;
const REDACTED = '[已隐去]';
function redactSecrets(text, secrets = []) {
  let out = String(text);
  for (const secret of secrets) if (secret && String(secret).length >= 8) out = out.split(String(secret)).join(REDACTED);
  // 复审 P2：键名和值可带引号（JSON、token="…"），键名可带前缀（access_token、auth_token、x-auth-token 等）；max_tokens 这类不动。
  return out
    .replace(/\b(Bearer)\s+[^\s"'|,;]+/gi, `$1 ${REDACTED}`)
    .replace(/(--?[\w-]*token(?![\w-])(?:=|\s+))(["']?)[^\s"'|,;]+/gi, `$1$2${REDACTED}`)
    .replace(/((["']?)\b[\w-]*token(?![\w-])\2\s*[:=]\s*)(["']?)[^\s"'|,;}&]+/gi, `$1$3${REDACTED}`)
    // 复审 P2-1：非 Bearer 的 Authorization 头（Basic / Token / Digest / 裸凭据），键名和值可带引号。
    .replace(/((["']?)\bAuthorization\2\s*[:=]\s*)(["']?)(?:(Basic|Token|Digest|Bearer)\s+)?[^\s"'|,;}&]+/gi,
      (m, head, q1, q2, scheme) => `${head}${q2}${scheme ? scheme + ' ' : ''}${REDACTED}`);
}
// 323 候选包真机：CodeAgent 起不来时先打一句原因，再打一长串「at …」调用栈。取尾部时跳过调用栈行，
// 优先留含 error / fatal / 失败 等字样的行和它的下一行（原因常换行写），不够 4 行再用最后几行补；全是调用栈时照旧取最后几行。
const STACK_LINE = /^at\s/;
const KEY_LINE = /error|fatal|exception|fail|unknown|cannot|denied|失败|错误|无法/i;
// 复审 P2-2：找到原因行时，非原因行各自截到 60 字，总长超了从尾部截，免得长帮助文字把开头的原因行挤掉。
const SIDE_LINE_MAX = 60;
function pickReasonLines(lines, max = 4) {
  const plain = lines.filter(l => !STACK_LINE.test(l));
  if (!plain.length) return { lines: lines.slice(-max), keyed: false };
  const keep = new Set(), key = new Set();
  plain.forEach((l, i) => { if (KEY_LINE.test(l)) { key.add(i); keep.add(i); if (i + 1 < plain.length) keep.add(i + 1); } });
  const idx = [...keep].sort((x, y) => x - y).slice(-max);
  for (let i = plain.length - 1; idx.length < max && i >= 0; i--) if (!idx.includes(i)) idx.push(i);
  const keyed = key.size > 0;
  const cap = (l, i) => (keyed && !key.has(i) && l.length > SIDE_LINE_MAX ? l.slice(0, SIDE_LINE_MAX - 1) + '…' : l);
  return { lines: idx.sort((x, y) => x - y).map(i => cap(plain[i], i)), keyed };
}
function outputTail(proc, { secrets = [] } = {}) {
  let tail = '';
  let ended = 0, streams = 0, onEnded = null;
  const done = new Promise(resolve => { onEnded = resolve; });
  for (const stream of [proc && proc.stdout, proc && proc.stderr]) {
    if (!stream || typeof stream.on !== 'function') continue;
    streams += 1;
    try { if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8'); } catch { /* 按块转字符串兜底 */ }
    stream.on('data', chunk => { tail = (tail + String(chunk)).slice(-OUTPUT_TAIL_BYTES); });
    stream.on('error', () => {});
    let counted = false;
    const end = () => { if (!counted) { counted = true; ended += 1; if (ended >= streams) onEnded(); } };
    stream.once('end', end); stream.once('close', end);
  }
  if (!streams) onEnded();
  return {
    // 进程退出后管道里可能还有没读完的字：最多等 waitMs；先读完就当场清掉这个等待定时器。
    async reason(waitMs = 300) {
      let timer = null;
      await Promise.race([done, new Promise(r => { timer = setTimeout(r, waitMs); })]);
      clearTimeout(timer);
      const { cleanReason } = require('./ansi-utils');
      // 复审 P2：先去颜色码再脱敏，免得颜色码夹在 Bearer 和凭据中间让脱敏漏掉。
      const { lines, keyed } = pickReasonLines(tail.split(/\r?\n/).map(l => redactSecrets(cleanReason(l, 100000), secrets).slice(0, 4000)).filter(Boolean));
      const text = lines.join(' | ');
      if (text.length <= 300) return text;
      return keyed ? text.slice(0, 299) + '…' : '…' + text.slice(-299);
    },
    close() {
      for (const stream of [proc && proc.stdout, proc && proc.stderr]) {
        try { if (stream && typeof stream.destroy === 'function' && !stream.destroyed) stream.destroy(); } catch { /* 已关 */ }
      }
      onEnded();
    },
  };
}

// 同一时间只起一个临时 serve：公司电脑内存紧，一个就占约 0.5 GB。
let chain = Promise.resolve();
// 正在跑的临时 serve（pid → 端口）。Hub 退出时 Windows 不会带走子进程，要主动结束（2026-11-05 审查）。
const activeServes = new Map();
// 用完后按 token 收尾没确认成功的临时 serve token（C4 r5）：退出时连同 activeServes 一起同步按 token 结束。
const leftTempTokens = new Set();
let shuttingDown = false;
// Windows 分层 Job Object 第 3 层（2026-11-23 P2）：每个临时 serve 一个盒子（temp-serve:<pid>:<代>），用完连脱离的 bun 一起结束。
const tempServeJobs = new Map(); // pid → 盒子 key
const jobQos = () => require('./win32-job-qos').getWin32JobQos();

function withTempServe(options, fn) {
  const task = () => runTempServe(options, fn);
  const next = chain.then(task, task);
  chain = next.catch(() => {});
  return next;
}

// ---------------------------------------------------------------- 影子用户目录（2026-11-23 黄区实测 Probe 6/7B）
// 普通 serve 无视 --config-dir，照读用户目录下 ~/.cac.json 顶层登记的全部 MCP：读一次额度要连带冷起 31 个子进程、约 1.5 GB。
// 把临时 serve 的 USERPROFILE/HOME 指向一个影子目录，里面的 .cac.json 是真实那份去掉 mcpServers 的副本（其他状态原样保留），
// --config-dir 仍指原账号目录读凭据：实测子进程 31 → 1、/api/v2/config/providers 与 /api/v1/session 照常 200。
// 真实 .cac.json 读不懂时：号池号用空配置（实测可行）；个人号不冒险，照旧用真实用户目录。
// 影子目录固定一个、反复复用（内容没变不重写），不会越积越多。AI_HUB_CODEAGENT_SERVE_SHADOW_HOME=0 可关。
const SHADOW_DIR_NAME = 'codeagent-serve-shadow-home';
function stripMcpServers(state) {
  const out = { ...state };
  delete out.mcpServers;
  if (out.projects && typeof out.projects === 'object' && !Array.isArray(out.projects)) {
    out.projects = Object.fromEntries(Object.entries(out.projects).map(([dir, p]) => {
      if (!p || typeof p !== 'object' || Array.isArray(p)) return [dir, p];
      const { mcpServers, ...rest } = p; void mcpServers; return [dir, rest];
    }));
  }
  out.mcpServers = {};
  return out;
}
// 返回影子目录路径；不该用或准备失败返回 ''（调用方照旧用真实用户目录）。
function prepareShadowHome({ env = process.env, dataDir = '', configDir = '', isPool = null, fsModule = fs } = {}) {
  if (env.AI_HUB_CODEAGENT_SERVE_SHADOW_HOME === '0') return '';
  const realHome = env.USERPROFILE || env.HOME || require('os').homedir();
  if (!realHome) return '';
  let pool = isPool;
  if (pool == null) { try { pool = !!(dataDir && require('./codeagent-pool').poolDirMatch(dataDir, configDir)); } catch { pool = false; } }
  let body;
  let raw = null;
  try { raw = fsModule.readFileSync(path.join(realHome, '.cac.json'), 'utf8'); } catch { raw = null; }
  if (raw == null) body = { mcpServers: {} };
  else {
    let parsed = null;
    try { parsed = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = stripMcpServers(parsed);
    else if (pool) body = { mcpServers: {} };
    else return '';
  }
  const dir = path.join(dataDir || require('os').tmpdir(), 'runtime', SHADOW_DIR_NAME);
  const file = path.join(dir, '.cac.json');
  const text = JSON.stringify(body, null, 2) + '\n';
  try {
    fsModule.mkdirSync(dir, { recursive: true });
    let same = false; try { same = fsModule.readFileSync(file, 'utf8') === text; } catch { /* 还没有 */ }
    if (!same) { const tmp = `${file}.${process.pid}.tmp`; fsModule.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 }); fsModule.renameSync(tmp, file); }
  } catch { return ''; }
  return dir;
}
function applyShadowHome(childEnv, dir) {
  if (!dir) return childEnv;
  // #3049：镜像用户目录里特意不放 .ai-hub-community，命令工具（hub-team / hub 认领结构化会话身份）要按真实用户目录找
  if (!childEnv.AI_HUB_REAL_HOME) childEnv.AI_HUB_REAL_HOME = childEnv.USERPROFILE || childEnv.HOME || require('os').homedir();
  childEnv.USERPROFILE = dir;
  childEnv.HOME = dir;
  return childEnv;
}

async function runTempServe({ command, configDirEnv, configDir, cwd, env = process.env, dataDir = '', readyTimeoutMs = 30000, spawnImpl = spawnServe, shadowHome = prepareShadowHome, sweepToken = killByToken } = {}, fn) {
  if (shuttingDown) return { ok: false, error: 'Hub 正在退出' };
  if (!command || !configDir) return { ok: false, error: '缺少 CodeAgent 命令或配置目录' };
  const started = Date.now();
  const port = await freePort();
  if (shuttingDown) return { ok: false, error: 'Hub 正在退出' };
  const token = crypto.randomBytes(32).toString('hex');
  let proc;
  // 工作目录不存在时 spawn 直接报 ENOENT（新装 Hub 的 probe-cwd 还没建过；读屏那条路会先建）
  try { fs.mkdirSync(cwd || configDir, { recursive: true }); } catch { /* 交给 spawn 报错 */ }
  // 影子用户目录只换给这一个临时进程；--config-dir 显式指向原账号目录，个人号凭据仍从真实的 ~/.cac 读。
  let shadow = '';
  try { shadow = shadowHome ? shadowHome({ env, dataDir, configDir }) : ''; } catch { shadow = ''; }
  const spawnedFrom = Date.now();
  try { proc = spawnImpl({ command, port, token, configDir, cwd: cwd || configDir, env: applyShadowHome(serveEnv(env, { configDirEnv, configDir }), shadow), captureOutput: true }); }
  catch (error) { return { ok: false, error: `启动 CodeAgent serve 失败：${error.message}` }; }
  if (proc.pid) activeServes.set(proc.pid, token);
  const output = outputTail(proc, { secrets: [token] });
  // 登记到数据目录：Hub 被强行结束时，下次启动按 token 清掉它（C4）。
  try { require('./codeagent-serve-registry').record(token, { pid: proc.pid, kind: 'temp', dataDir }); } catch { /* 登记失败不影响 */ }
  const jobKey = proc.pid ? jobQos().assign(`temp-serve:${proc.pid}`, proc.pid, { minStartMs: spawnedFrom - 1000, maxStartMs: Date.now() + 2000, layer: 'temp-serve' }) : '';
  if (jobKey) tempServeJobs.set(proc.pid, jobKey);
  let exited = false, exitCode = null, spawnError = '', readyMsSeen = false;
  const exitPromise = new Promise(resolve => {
    proc.once('exit', code => { exited = true; exitCode = code; resolve(); });
    proc.once('error', error => { exited = true; spawnError = (error && error.message) || String(error); resolve(); });
  });
  try {
    let ready = false;
    while (Date.now() - started < readyTimeoutMs && !exited) {
      const res = await request(port, token, HEALTH_PATH, { timeoutMs: 2000 });
      if (res.status && res.status < 500) { ready = true; break; }
      await new Promise(r => setTimeout(r, 300));
    }
    readyMsSeen = ready;
    if (!ready) {
      if (exited && !spawnError) {
        const said = await output.reason();
        return { ok: false, error: `CodeAgent serve 启动后退出了（退出码 ${exitCode}）${said ? `：${said}` : ''}` };
      }
      return { ok: false, error: exited ? `启动 CodeAgent serve 失败：${spawnError}` : 'CodeAgent serve 没有按时就绪' };
    }
    const readyMs = Date.now() - started;
    const result = await fn({ port, get: (pathname, opts) => getJson(port, token, pathname, opts) });
    return { ...result, readyMs };
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) };
  } finally {
    output.close();
    // 登记（activeServes）留到结束完成后才摘：收尾途中 Hub 退出，shutdownTempServes 还找得到它（C4）。
    // 先整盒结束（含脱离父进程的 bun），原来的按进程树 + 端口结束照旧兜底。
    // 最多等 3 秒，超时照常走下面的进程树 + 端口结束（盒子在后台继续收）。
    if (jobKey) { tempServeJobs.delete(proc.pid); await Promise.resolve(jobQos().terminate(jobKey, { timeoutMs: 3000 })).catch(() => null); }
    if (!exited) {
      await killTree(proc.pid);
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 5000))]);
    }
    // 不按端口找占用者杀（端口可能已被别的进程复用，第三轮审查）：一律再按本次启动的随机 token 找一遍。
    // C4 r5（F1 真机 12-11）：exited 只说明外层 cmd 没了；真正的 serve 会脱离启动壳的进程树，正常读完、盒子和进程树都结束后
    // 它仍常驻（能力探测的 serve 在 Hub 退出后第 60 秒还在）。所以不再以「cmd 已退」为准，每次都按 token 收。
    // 按 token 查询失败：不撤登记，token 留在 leftTempTokens，Hub 退出时同步再收、下次启动再清扫。
    let swept = false;
    let killed = null;
    try { killed = await sweepToken(token, { strict: true }); swept = true; } catch { swept = false; }
    // 收尾留痕（C4 r5 F1 复核 12-11）：用完当场收掉的探测 serve 不会再出现在退出收尾名单里，这一行是它起过、被收掉的证据。
    console.log(swept ? `[codeagent-serve] 临时 serve 用完：按 token 结束 ${Array.isArray(killed) ? killed.length : 0} 个`
      : '[codeagent-serve] 临时 serve 用完：按 token 查询失败，留到退出时再收');
    if (proc.pid) activeServes.delete(proc.pid);
    if (swept) { try { require('./codeagent-serve-registry').forget(token, { dataDir }); } catch { /* 撤不掉下次启动再清 */ } }
    else leftTempTokens.add(token);
  }
}

// ---------------------------------------------------------------- 返回值解析
// 字段按公司真机 1.2615.02.03 个人账号实测（Q-1030-07）：
// /api/v2/config/providers → { providers:[{ id:'w3', status, models:{ <模型>:{ id, display_name, max_context_tokens,
//   originCoefficient:'0x', idleCoefficient, isIdle, load } } }], busyIdleDefinition:{ discount_status:'闲时2折进行中' },
//   creditUsage:{ quotas:[{ type:'CPM'|'CPD_Peak'|'CPD_Valley', used, total, remaining, usageRatio, resetAt }] } }
// /api/v2/model/<模型>/quota → { quotas:[{ type:'TPD'|'TPH'|'TPM', used_quota:'0', total_quota:'400000000', remaining_quota, reset_at }] }
// 或 null（模型名大小写不对时，要用清单里的 id）。
const num = value => { const n = value == null || value === '' ? NaN : Number(value); return Number.isFinite(n) ? n : null; };
const text = value => (typeof value === 'string' ? value.trim() : '');

function parseProviders(data) {
  const models = [];
  // 没收进来的供应商（status 不是 available）记下 id、status、模型数，写进 serve-read 日志：2026-11-18 反馈「配了很多模型只出现 5 个」，
  // 当时日志只有收进来的 5 个，看不出其余供应商是被这里丢掉了还是 serve 本来就没报（公司回执 Q-1119-12：自配供应商的 status 取值没有文档）。
  const skipped = [];
  for (const provider of Array.isArray(data && data.providers) ? data.providers : []) {
    if (provider && provider.status && provider.status !== 'available') {
      const ids = provider.models && typeof provider.models === 'object' ? Object.entries(provider.models).map(([key, info]) => text(info && info.id) || text(key)) : [];
      // modelIds（2026-11-19 反馈「模型列表只保留能用的」）：下拉把这些模型收进「暂不可用」一组并写明原因，不再悄悄消失。
      skipped.push({ id: text(provider.id) || '?', status: text(provider.status), models: ids.length,
        modelIds: ids.filter(id => id && id !== 'default' && require('./model-id').isSafeModelId(id)).slice(0, 30),
        label: text(provider.display_name || provider.name) || text(provider.id) });
      continue;
    }
    const map = provider && provider.models && typeof provider.models === 'object' ? provider.models : {};
    for (const [key, info] of Object.entries(map)) {
      const id = text(info && info.id) || text(key);
      const providerId = text(provider.id), group = text(info && (info.group || info.groupId)) || text(provider.group || provider.groupId);
      const providerKey = group ? `${providerId}/${group}` : providerId;
      if (!id || id === 'default' || models.some(m => m.id.toLowerCase() === id.toLowerCase() && m.provider === providerKey)) continue;
      models.push({ id, label: text(info && info.display_name) || id, provider: providerKey, providerLabel: [text(provider.display_name || provider.name) || providerId, group].filter(Boolean).join(' / '),
        contextWindow: num(info && info.max_context_tokens), coefficient: text(info && info.originCoefficient),
        idleCoefficient: text(info && info.idleCoefficient), isIdle: info && typeof info.isIdle === 'boolean' ? info.isIdle : null,
        // 公司真机 1.2615.02.05：模型清单只标 supports_thinking，不列档位（思考强度按 thinking_config 预算传）。
        thinking: info && typeof info.supports_thinking === 'boolean' ? info.supports_thinking : null,
        load: text(info && info.load) });
    }
  }
  const credit = (Array.isArray(data && data.creditUsage && data.creditUsage.quotas) ? data.creditUsage.quotas : [])
    .map(q => ({ type: text(q && q.type), used: num(q && q.used), total: num(q && q.total), remaining: num(q && q.remaining), resetAt: text(q && q.resetAt) }))
    .filter(q => q.type && q.total !== null);
  return { models, credit, discount: text(data && data.busyIdleDefinition && data.busyIdleDefinition.discount_status), skipped };
}

function parseQuota(data) {
  return (Array.isArray(data && data.quotas) ? data.quotas : [])
    .map(q => ({ type: text(q && q.type), used: num(q && q.used_quota), total: num(q && q.total_quota), resetAt: text(q && q.reset_at) }))
    .filter(q => q.type && q.total !== null);
}

// 读一个账号：模型清单 + 账号额度 + 每个模型的配额。models 为空当失败（调用方回落读屏）。
// 账号已有 Hub 自己起的共享 serve（core/codeagent-serve-host.js，token 由 Hub 持有）时直接借它读，不再冷起临时 serve；
// 借用期间占一个引用，读完归还（不打断它的空闲关闭计时以外的任何事）。借用失败（连不上）再退回临时 serve。
async function withAccountServe(options, fn, { hostFor = configDir => require('./codeagent-serve-host').runningHost(configDir) } = {}) {
  let host = null;
  try { host = options && options.configDir ? hostFor(options.configDir) : null; } catch { host = null; }
  if (host && host.running && host.port && host.token) {
    host.retain();
    try {
      const started = Date.now();
      const health = await request(host.port, host.token, HEALTH_PATH, { timeoutMs: 2000 });
      if (health.status && health.status < 500) {
        const result = await fn({ port: host.port, get: (pathname, opts) => getJson(host.port, host.token, pathname, opts) });
        if (result && result.ok) return { ...result, readyMs: Date.now() - started, reused: true };
      }
    } catch { /* 退回临时 serve */ } finally { host.release(); }
  }
  return withTempServe(options, fn);
}

// serve 连上了、但这个号一个模型都没有（core/codeagent-model-probe.js describeModelReadFailure 据此换成人话）。
const SERVE_EMPTY_MODELS = 'serve 返回的模型清单是空的';
async function readAccount(options, deps) {
  return withAccountServe(options, async ({ get }) => {
    const providers = await get('/api/v2/config/providers');
    if (!providers.ok) return { ok: false, error: `读模型清单失败：${providers.error}` };
    const parsed = parseProviders(providers.data);
    if (!parsed.models.length) return { ok: false, error: SERVE_EMPTY_MODELS, skipped: parsed.skipped };
    const quotas = {};
    for (const model of parsed.models) {
      const quota = await get(`/api/v2/model/${encodeURIComponent(model.id)}/quota`, { retries: 1 });
      if (quota.ok) quotas[model.id] = parseQuota(quota.data);
    }
    return { ok: true, source: 'serve', models: [...new Set(parsed.models.map(m => m.id))], details: parsed.models, credit: parsed.credit,
      discount: parsed.discount, quotas, at: new Date().toISOString(), skipped: parsed.skipped };
  }, deps);
}

// 换成 /model 菜单用量快照的格式（core/codeagent-usage-menu.js recordUsage），额度条和模型下拉不用分两套显示：
//   credit: { monthly / busyDay / idleDay: { used, total, pct } }；models: [{ name, factor, load, day / hour / min: { used:'29.16M', total:'400M', pct } }]
// serve 只给「闲时2折进行中」这类状态，不给倒计时：idleDiscountIn 留空。
const CREDIT_KEY = { CPM: 'monthly', CPD_Peak: 'busyDay', CPD_Valley: 'idleDay' };
const WINDOW_KEY = { TPD: 'day', TPH: 'hour', TPM: 'min' };
const round2 = n => Math.round(n * 100) / 100;
const pctOf = (used, total) => (Number.isFinite(used) && total > 0 ? round2((used / total) * 100) : null);
function tokens(n) {
  if (!Number.isFinite(n)) return '';
  for (const [unit, size] of [['B', 1e9], ['M', 1e6], ['K', 1e3]]) if (Math.abs(n) >= size) return `${round2(n / size)}${unit}`;
  return String(n);
}
function toUsageSnapshot(read) {
  if (!read || !read.ok) return null;
  const credit = {};
  for (const q of read.credit || []) {
    const key = CREDIT_KEY[q.type];
    if (key && q.total > 0) credit[key] = { used: Number.isFinite(q.used) ? String(round2(q.used)) : null, total: String(round2(q.total)), pct: pctOf(q.used, q.total) };
  }
  const discount = /(\d+(?:\.\d+)?)\s*折/.exec(read.discount || '');
  const models = (read.details || []).map(m => {
    const out = { name: m.id, factor: m.coefficient || null, load: m.load || null, day: null, hour: null, min: null };
    for (const q of (read.quotas && read.quotas[m.id]) || []) {
      const key = WINDOW_KEY[q.type];
      if (key && q.total > 0) out[key] = { used: tokens(q.used), total: tokens(q.total), pct: pctOf(q.used, q.total) };
    }
    if (!out.day) out.quotaUnavailable = true;
    return out;
  });
  const hasCredit = Object.keys(credit).length > 0;
  if (!hasCredit && !models.length) return null;
  return { modelsComplete: !!read.models?.length && read.models.every(id => models.some(model => model.name === id && model.day)),
    ...(models.some(model => model.quotaUnavailable) ? { modelsRead: { status: 'partial', diagnostic: false } } : {}),
    credit: hasCredit ? { monthly: credit.monthly || null, busyDay: credit.busyDay || null, idleDay: credit.idleDay || null,
    idleDiscountIn: null, idleDiscount: discount ? `${discount[1]}折` : null } : null, models };
}

// 模型目录和额度默认走本机临时 serve；环境变量 =0 仍可关闭。
function serveEnabled(dataDir, env = process.env) {
  const flag = env.AI_HUB_CODEAGENT_SERVE;
  if (flag === '0' || flag === '1') return flag === '1';
  return true;
}

// Hub 退出时调用：不再起新的，并同步结束正在跑的（进程脱离父进程时再按端口结束）。同步是因为退出流程不会等异步的清理。
// 先查端口占用者再杀：外层 cmd 一死，进程树就断了，只能靠端口找到真正的 serve。每步最多等 5 秒，超时的交给后台接着杀，退出最多卡十几秒。
// token：有就不按端口找占用者（端口可能已被复用，会误杀别的进程），改由后台按 token 精确补杀（第三轮审查）。
function killServeSync(pid, port, { exec = execFileSync, background = killInBackground, timeoutMs = 3000, token = '', byToken = killByTokenInBackground } = {}) {
  const quiet = { windowsHide: true, timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' };
  if (process.platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ } return; }
  // 有 token：不按端口反查占用者（端口可能已被复用），只结束自己的进程树，再由后台按 token 补杀；结束进程树同样放过 Office（终审 4）。
  let owner = null;
  if (!token) try {
    const line = exec('netstat', ['-ano', '-p', 'TCP'], quiet).split(/\r?\n/).find(l => new RegExp(`127\\.0\\.0\\.1:${port}\\s+\\S+\\s+LISTENING\\s+\\d+`, 'i').test(l));
    const found = line && Number(line.trim().split(/\s+/).pop());
    if (Number.isFinite(found) && found > 0 && found !== pid) owner = found;
  } catch { /* netstat 超时或端口没人占，只杀进程树 */ }
  for (const target of owner ? [pid, owner] : [pid]) {
    if (exec === execFileSync) { // 放过 Office 子树；没结束干净就后台再试（同样跳过 Office），不吞失败
      const spared = require('./office-safe-kill').killTreeSparingOfficeSync(target);
      if (spared === false) { console.warn(`[codeagent-serve] 跳过 Office 结束进程树 ${target} 没成功，后台再试一次`); background(target); }
      if (spared !== null) continue;
    }
    try { exec('taskkill', ['/T', '/F', '/PID', String(target)], quiet); }
    catch (error) { if (error.code === 'ETIMEDOUT' || error.signal || pidAlive(target)) background(target); }
  }
  if (token) byToken(token);
}
// 退出时按 token 同步收尾的公共部分：结束、记一行、撤登记（只撤确认没了的）。
function finishTokensSync(tokens, killTokens = killByTokensSync, label = '') {
  const list = (tokens || []).filter(Boolean);
  // 没有要收的也记一行（C4 r5：F1 真机日志里没有收尾行，分不清「没走到」还是「名单为空」）。
  if (!list.length) { try { console.log(`[codeagent-serve] 退出收尾(${label})：没有登记中的 serve`); } catch { /* 日志失败不影响退出 */ } return { left: [] }; }
  const left = killTokens(list);
  const gone = left === null ? [] : list.filter(t => !left.includes(t));
  try { for (const t of gone) require('./codeagent-serve-registry').forget(t); } catch { /* 下次启动再清 */ }
  try { console.log(`[codeagent-serve] 退出收尾(${label})：按 token 结束 ${list.length} 个，${left === null ? '查询没成功，留给下次启动清扫' : `还在 ${left.length} 个`}`); } catch { /* 日志失败不影响退出 */ }
  return { left };
}
function shutdownTempServes({ killSync = killServeSync, killTokens = killByTokensSync } = {}) {
  shuttingDown = true;
  const running = [...activeServes];
  activeServes.clear();
  // 盒子尽力结束（异步）；Hub 进程退出时内核关掉句柄同样会结束盒里进程。同步结束照旧。
  for (const key of tempServeJobs.values()) jobQos().terminate(key).catch(() => null);
  tempServeJobs.clear();
  for (const [pid, token] of running) killSync(pid, 0, { token, byToken: () => false });
  // 进程树之外（脱离启动壳的 serve）：同步按 token 再结束一遍；确认没了的撤掉启动登记，还在的留给下次启动清扫（C4 r3）。
  // 用完时没收干净的（leftTempTokens）一并收（C4 r5）。
  const tokens = [...new Set([...running.map(([, token]) => token), ...leftTempTokens])];
  leftTempTokens.clear();
  finishTokensSync(tokens, killTokens, 'temp');
  return running.length;
}
// 只给测试用：同一进程里还要继续测别的。
// 退出被取消（有会话没能安全收尾等）：恢复临时 serve，读额度、读模型清单照常（C4 起退出一开始就结束临时 serve）。
function resumeTempServes() { shuttingDown = false; }
function resetTempServeShutdownForTest() { shuttingDown = false; }
// 正在跑的临时 serve 的 PID（关会话补杀进程树时作为保护名单，绝不误杀）。
function tempServePids() { return [...activeServes.keys()]; }

// 额度读取（2026-11-05 用户定：放开）：所有电脑都可经临时 serve 读额度，AI_HUB_CODEAGENT_SERVE=0 可关。
// 选模型、启动传参仍跟 serveEnabled 走，不受这里影响。
function quotaReadEnabled(env = process.env) { return env.AI_HUB_CODEAGENT_SERVE !== '0'; }

module.exports = { SERVE_EMPTY_MODELS, liveTokens, killByToken, killByTokenInBackground, killByTokensInBackground, killByTokensSync, finishTokensSync, tempServeJobKeys: () => [...tempServeJobs.values()], spawnServe, serveEnv, applyFastShellEnv, prepareShadowHome, applyShadowHome, stripMcpServers, withAccountServe, tempServePids, SHADOW_DIR_NAME, killServeSync, killTree, serveEnabled, quotaReadEnabled, shutdownTempServes, resumeTempServes, resetTempServeShutdownForTest, withTempServe, request, getJson, freePort, portOwner, HEALTH_PATH, parseProviders, parseQuota, readAccount, toUsageSnapshot };
Object.assign(module.exports, { SERVE_DISABLED_MCP_MIN_VERSION, serveDisabledMcpVersionOk, serveDisabledMcpSupported });
