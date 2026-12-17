'use strict';

// Hub 的 CLI hook 用哪个解释器执行。
//
// 私人版沿用 Python（session-hub-hook.py，经过长期实战）。社区版面向干净的
// Windows：那里 `python` 往往只是应用商店占位程序，hook 会静默失败，卡片永远
// 等不到完成。所以社区版原来用系统自带的 PowerShell 执行 session-hub-hook.ps1，
// 只做原样转发，字段提取在 Hub 里完成（core/hook-payload.js）。
//
// 2026-12-03 卡顿治理：每个 hook 事件冷启动一个 PowerShell 约 1.2 CPU 秒（低配实测台：95 秒里 73 个
// powershell 共 85 CPU 秒，超过 Electron 全部进程）。社区版改由 Hub 自带的 Electron 以 Node 方式
// （ELECTRON_RUN_AS_NODE）跑 session-hub-hook.js，行为与 .ps1 逐项一致。入口是配置目录 scripts 下生成的
// session-hub-hook.cmd：Electron 路径写死在里面，路径失效（如升级换了目录）或非 ASCII 时自动改走 .ps1。
//
// 命令开头：原来要求首词是裸命令名（powershell）。这里用带引号的 .cmd 绝对路径：Claude / CodeAgent 经
// Git Bash 执行、替身与 cmd /d /s /c 执行，两种 shell 下（含带空格路径、stdin、退出码 2）实测一致；
// 不往会话 PATH 里塞启动器，是因为这份 settings.json 同事自己在终端里开的 CodeAgent 也在用，
// 那里没有 Hub 的 PATH，裸命令名会找不到、每个事件报一次 hook 错误。
// Codex 的 hooks.json（2026-12-07 起）同样用 .cmd 入口，写法见 hookCommand 的 shell === 'cmd' 分支（core/codex-hook-integration.js）。
// CLAUDE_HUB_HOOK_RUNNER=powershell 一键回退；=python / =electron 用于测试两条路径。
//
// 外壳（2026-12-04 无 Git 环境真机实测，CodeAgent 1.2615.02.05）：Claude Code 与 CodeAgent 执行 hook 都是「有 Git Bash 用 bash，
// 没有就用 PowerShell」。没有 Git Bash 时原来的 powershell -File 命令等于每个 hook 起两个 PowerShell（外壳一个、脚本一个）。
// 所以按外壳写两种命令，都不依赖 Git：
//   - bash：  "<scripts>\session-hub-hook.cmd" <事件>
//   - PowerShell：& '<scripts>\session-hub-hook.cmd' <事件>; exit $LASTEXITCODE
//     （& 调 .cmd，stdin 照样透传；退出码交回，ask-gate 的 2 才能拒绝。外壳那一个 PowerShell 是 CLI 起的，省不掉。）
// 外壳按本机的 Git Bash 判断（审查 r1）：
//   - 标准位置或环境变量指定的 Git（CLI 自己也找得到）→ bash 写法；全机没有 Git → PowerShell 写法；
//   - 只有 Hub 自己装的、或深度查找才找到的 Git：Hub 启动的会话带着 CLAUDE_CODE_GIT_BASH_PATH 走 bash，用户在自己终端里开的
//     CLI 找不到它、走 PowerShell——同一份 settings 两种外壳都会用到，单一外壳的写法总有一边报错（bash 里的 PowerShell 写法
//     还会因退出码 2 把提问、停止、工具全拦下）。这种情况退回两种外壳都能跑的 powershell -File（CLAUDE_HUB_HOOK_SHELL 指定的除外）。
// 什么时候不用 .cmd、退回 powershell -File：
//   - 配置目录路径含 & % $ ^ ! < > | " ` 或换行：cmd 解析 .cmd 路径时这些字符会把命令拆开或被展开（中文、空格、括号可以）；
//   - 入口 .cmd 没写成（杀软拦截、只读、被占用）或不在：settings 不能指向不存在的文件。

const fs = require('fs');
const path = require('path');

const RUNNERS = Object.freeze({
  python: { script: 'session-hub-hook.py', prefix: 'python' },
  powershell: {
    script: 'session-hub-hook.ps1',
    prefix: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File',
  },
  electron: { script: 'session-hub-hook.cmd', prefix: '' },
});

// Electron 主进程里才默认走 electron：Hub 以外（单测、命令行工具）调用时保持原来的 powershell。
function electronRunnerUsable(execPath = process.execPath, versions = process.versions) {
  if (process.platform !== 'win32' || !versions || !versions.electron) return false;
  return launcherSafePath(execPath) && fs.existsSync(execPath);
}

// 批处理按系统代码页读文件：非 ASCII、% 和 ^ ! & 这类字符会被 cmd 改写，这样的路径不用 electron。
function launcherSafePath(p) {
  return typeof p === 'string' && p.length > 0 && /^[\x20-\x7e]+$/.test(p) && !/[%^!&<>|"]/.test(p);
}

// hook 命令会经 Git Bash → cmd 执行：配置目录里出现这些字符就不用 .cmd（中文和空格保留）。
function hookDirSafe(dir) {
  return typeof dir === 'string' && dir.length > 0 && !/[&%$^!<>|"`\r\n\u2018-\u201b]/.test(dir);
}

// 'standard'：CLI 自己也找得到的 Git（环境变量指定、常见安装位置、PATH 上）；'private'：只有 Hub 找得到（Hub 自己装的、深度查找到的）；null：没有。
function gitBashPresent(env) {
  try {
    const hit = require('./git-bash').locateGitBash(env);
    if (!hit) return null;
    return hit.source === 'hub' || hit.deep ? 'private' : 'standard';
  } catch { return null; }
}

// scriptsDir：配置目录下的 scripts。给了就核对路径字符；requireLauncher（默认 true）时还要求入口 .cmd 已经在，
// 只用于「写 settings」——生成入口那一步传 false（还没写出来）。gitBash 可注入（单测）。
function hookRunnerName(env = process.env, { community = require('./distribution').community, scriptsDir = null,
  requireLauncher = true, fsModule = fs, gitBash = gitBashPresent } = {}) {
  const requested = String(env.CLAUDE_HUB_HOOK_RUNNER || '').trim().toLowerCase();
  let name = RUNNERS[requested] ? requested : (!community ? 'python' : (electronRunnerUsable() ? 'electron' : 'powershell'));
  if (name !== 'electron') return name;
  if (hookShell(env, { gitBash }) === 'mixed') return 'powershell';
  if (scriptsDir != null) {
    if (!hookDirSafe(scriptsDir)) return 'powershell';
    if (requireLauncher) { try { if (!fsModule.existsSync(path.join(scriptsDir, RUNNERS.electron.script))) return 'powershell'; } catch { return 'powershell'; } }
  }
  return name;
}

// CLI 执行 hook 用的外壳：有 Git Bash 用 bash，没有用 PowerShell。CLAUDE_HUB_HOOK_SHELL=bash|powershell 可指定
// （CLI 与 Hub 找 Git Bash 的结果不一致时手动纠正；单测也用它），gitBash 可注入。
// 返回 'bash' / 'powershell'；'mixed'＝只有 Hub 找得到的 Git，两种外壳都可能用到（调用方退回 powershell -File）。
function hookShell(env = process.env, { gitBash = gitBashPresent } = {}) {
  const forced = String(env.CLAUDE_HUB_HOOK_SHELL || '').trim().toLowerCase();
  if (forced === 'bash' || forced === 'powershell') return forced;
  const kind = gitBash(env);
  if (kind === 'private') return 'mixed';
  return kind ? 'bash' : 'powershell';
}

function hookRunner(env = process.env, options = {}) {
  const name = hookRunnerName(env, options);
  const runner = { name, ...RUNNERS[name] };
  if (name === 'electron') runner.shell = options.shell || hookShell(env, options);
  return runner;
}

// scriptPath 是写进 JSON 前已把 \ 双写的路径（bash 双引号里照用）；PowerShell 单引号里反斜杠不转义，还原成单写。
// shell === 'cmd'：Codex 的 hooks.json（不经 Git Bash）。scriptPath 是原样路径（写 JSON 时再转义）。
// 2026-12-07 用真实 Codex 0.171 探针实测它的执行方式：把命令按引号规则拆成「程序 + 参数」直接启动，.cmd 程序再由
// cmd.exe /c ""程序" 参数" 执行。程序这一段只能是不带引号的路径——带引号的 .cmd 路径（有没有空格都一样）、^ 转义的空格
// 都启动失败（SessionStart Failed）；参数里带引号的路径没问题（以前的 powershell -File "…" 就是这样跑通的）。所以：
//   - 路径没有空白：直接写 <路径> <事件>（一个 cmd.exe，最省）；
//   - 路径有空白：写 cmd /d /c call "<路径>" <事件>，程序是 cmd，.cmd 路径作为带引号的参数（多一个 cmd.exe，仍比 powershell 快一个数量级）。
//   - 路径没有空白、但含 ( ) , ;：直接写法、call 写法、^ 转义在真实 Codex 里都启动失败（实测），这种目录由
//     core/codex-hook-integration.js 整条退回原来的 powershell 写法（= 不受影响，实测直接写法可用）。
// 两种写法退出码都原样交回。
//
// 2026-12-11 免起进程（HUB-H CodeAgent 提速，公司真机实测每个 hook 冷起 Electron 约 0.26–0.36 秒）：bash / PowerShell 两种写法在
// 外壳里先用内建判断，用不上时直接 exit 0，不起 .cmd 与 Electron：
//   - 转发类事件（除 ask-gate、upload-guard 外）：没有 CLAUDE_HUB_SESSION_ID 就退出——脚本自己也是这样立即退出的
//   - 结构化（stream-json 卡片）Claude 会话（CLAUDE_HUB_NATIVE_PROTOCOL=1，2026-12-16 提速 ③）：Hub 对它们的转发一律 202 丢弃
//     （main.js native-protocol-authority，状态以 stream-json 协议为准），只有 instructions-loaded 有用（记忆规则加载凭据），
//     其余转发类事件在外壳里直接退出，不再起 .cmd + Electron、不发 HTTP；
//   - ask-gate：AI_HUB_NO_CHOICE 不是 1 就退出（脚本 askGate 同样不读 stdin 直接返回）；
//   - upload-guard：只 bash 写法加「超集预筛」，见 UPLOAD_PREFILTER；PowerShell 写法不预筛、每条都判。
// 命令仍以「<事件>」或「<事件>; exit $LASTEXITCODE」结尾，hookEventOf 照样认出是哪条：老配置里的旧写法被 Hub 核对时按事件名
// 认出并原地换成新写法（core/claude-hook-integration.js），别人的钩子不含 session-hub-hook 不受影响。
function hookCommand(runner, scriptPath, arg) {
  if (runner && runner.name === 'electron' && runner.shell === 'cmd') {
    const p = String(scriptPath);
    return /\s/.test(p) ? `cmd /d /c call "${p}" ${arg}` : `${p} ${arg}`;
  }
  if (runner && runner.name === 'electron') {
    if (runner.shell === 'powershell') {
      const p = String(scriptPath).replace(/\\\\/g, '\\').replace(/'/g, "''");
      const call = `& '${p}' ${arg}; exit $LASTEXITCODE`;
      if (arg === 'upload-guard') return call;
      if (arg === 'ask-gate') return `if ($env:AI_HUB_NO_CHOICE -ne '1') { exit 0 }; ${call}`;
      if (arg === 'instructions-loaded') return `if (-not $env:CLAUDE_HUB_SESSION_ID) { exit 0 }; ${call}`;
      return `if (-not $env:CLAUDE_HUB_SESSION_ID -or $env:CLAUDE_HUB_NATIVE_PROTOCOL -eq '1') { exit 0 }; ${call}`;
    }
    const call = `"${scriptPath}" ${arg}`;
    if (arg === 'upload-guard') {
      // 预筛只读 stdin 一次（bash 内建 read），要判定时原样交给 .cmd；全程不起外部进程。
      // read 在读到 EOF 时返回 1：加 || :，用户经 BASH_ENV 开了 set -e 时也不会在判定前退出（审查 P2-1）。
      return `LC_ALL=C; IFS= read -r -d '' p || :; q=\${p#*'"tool_input"'}; shopt -s nocasematch; re='${UPLOAD_PREFILTER}'; `
        + `[[ $q =~ $re || $p =~ webfetch ]] || exit 0; printf '%s' "$p" | ${call}`;
    }
    if (arg === 'ask-gate') return `[ "$AI_HUB_NO_CHOICE" = 1 ] || exit 0; ${call}`;
    if (arg === 'instructions-loaded') return `[ -n "$CLAUDE_HUB_SESSION_ID" ] || exit 0; ${call}`;
    return `[ -n "$CLAUDE_HUB_SESSION_ID" ] && [ "\${CLAUDE_HUB_NATIVE_PROTOCOL:-}" != 1 ] || exit 0; ${call}`;
  }
  // 会拒绝的两条（ask-gate、upload-guard）末尾交回退出码（2026-12-17）：CLI 用 PowerShell 外壳执行 hook 时（机器上没有 Git Bash），
  // 末尾是外部程序的命令以退出码 1 结束，脚本的退出码 2（拒绝）丢掉、拦不住。绿区真机（CodeAgent，无 Git Bash）三次实测这种写法的
  // upload-guard 全没拦住；同 core/workspace-guard.js 的做法补「; exit $LASTEXITCODE」：PowerShell 里交回外部程序的退出码，
  // bash 里 $LASTEXITCODE 为空、exit 交回上一条的退出码，同样是 2。其余事件只转发、不拒绝，写法不变（老配置不必重写）。
  // Codex 的 hooks.json 不经外壳、也不登记这两条（core/codex-hook-integration.js），不受影响。
  const call = `${runner.prefix} "${scriptPath}" ${arg}`;
  return GATE_EVENTS.has(arg) ? `${call}; exit $LASTEXITCODE` : call;
}
const GATE_EVENTS = new Set(['ask-gate', 'upload-guard']);

// upload-guard 的 bash 预筛（2026-12-11）：必须是 scripts/session-hub-hook.js 里 UPLOAD_RE 的严格超集——宁可多交给脚本判定，绝不漏判。
// 脚本判的是 JSON.stringify(tool_input)，预筛看的是 CLI 送来的原始载荷里 "tool_input" 之后的部分，两者都是 JSON 文本，差别只在
// 编码：原始载荷可能把非 ASCII 字符、< > & ' 写成 \uXXXX，把控制字符写成长形式 \u00XX（JSON.stringify 用 \n \t 这类短形式）。所以：
//   - UPLOAD_RE 每个分支都含下面某个字样（大小写不敏感，与 /i 一样只折叠 ASCII）；
//   - 分支要求的「前面是空白、引号、括号或非单词字符」放宽成「不是字母数字（或下划线、连字符）」或「前面是一个 \uXXXX 转义」，
//     「后面是空白」放宽成「后面不是单词字符」（\uXXXX 以反斜杠开头、Unicode 空白在 C 区域是 ≥0x80 的字节，都算）；
//   - 载荷里出现长形式的控制字符转义 \u000x / \u001x 一律交给判定（短形式与长形式拼出的字样不同，例如 \ncat 与 \u000acat）。
// 反斜杠写成方括号 [\]：Git Bash 的正则库编译不了 \\（实测返回 2、整条判不出来）；方括号里的反斜杠在 POSIX 与 JS 里都是字面量。
// 前提：CLI 不把 ASCII 字母、数字、点、连字符写成 \u 转义（各主流 JSON 编码器都不会）。不含单引号（放在 bash 单引号里）。
const ESC = '[\\\\]u[0-9a-fA-F]{4}'; // 一个 \uXXXX 转义（正则文本是「[两个反斜杠]u…」，方括号里重复的反斜杠仍只匹配一个反斜杠）
const ESC2 = '[\\\\][bfnrt]'; // JSON 里换行、制表等的两字符转义（12-11：换行后的 scp、-d 曾漏判）
const UPLOAD_PREFILTER = [
  `(^|[^a-zA-Z0-9_-]|${ESC}|${ESC2})(-[dft]|--(data|form|json))`, // -d -F -T --data* --form* --json（--upload-file 见 upload）
  `(^|[^a-zA-Z0-9_]|${ESC}|${ESC2})(scp|sftp|rsync|ssh|ftp|tftp|nc|ncat|socat|telnet)[^a-zA-Z0-9_]`,
  `(-x|-request)([^a-zA-Z0-9_]|${ESC}|${ESC2})*p(ost|ut|atch)`, // -X POST、-XPUT、--request 'PATCH'
  '-body', '-infile', '-form', 'upload', 'method', 'urlopen', '[.]p(ost|ut|atch)', 'push', 'websocket', 'mailmessage',
  '[\\\\]u00[01][0-9a-fA-F]',
].join('|');

// hook 命令对应的事件名（判断「是不是 Hub 同一条 hook、只是换了写法」用）：去掉 PowerShell 写法末尾交回退出码的那一段。
function hookEventOf(command) {
  return String(command || '').trim().replace(/;\s*exit \$LASTEXITCODE$/i, '').trim().split(/\s+/).pop();
}

// 生成 scripts/session-hub-hook.cmd。Electron 路径或 .js 不在时落回同目录的 .ps1（逐项等价），
// 所以升级换了安装目录、文件被删，hook 照样能用；Hub 每次核对配置时按当前 Electron 路径重写。
function hookLauncherContent(electronPath = process.execPath) {
  const lines = ['@echo off',
    'rem AI Hub hook launcher, generated by the Hub (core/hook-runner.js). Do not edit: it is rewritten.',
    'setlocal'];
  if (launcherSafePath(electronPath)) {
    lines.push(`if not exist "${electronPath}" goto ps`,
      'if not exist "%~dp0session-hub-hook.js" goto ps',
      'set ELECTRON_RUN_AS_NODE=1',
      `"${electronPath}" "%~dp0session-hub-hook.js" %1`,
      'exit /b %errorlevel%');
  }
  lines.push(':ps',
    'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0session-hub-hook.ps1" %1',
    'exit /b %errorlevel%', '');
  return lines.join('\r\n');
}

function writeHookLauncher(scriptsDir, { electronPath = process.execPath, fsModule = fs } = {}) {
  const file = path.join(scriptsDir, RUNNERS.electron.script);
  const want = hookLauncherContent(electronPath);
  try { if (fsModule.readFileSync(file, 'utf8') === want) return false; } catch { /* 还没有 */ }
  fsModule.mkdirSync(scriptsDir, { recursive: true });
  // 原子写：先写临时文件再改名，正在跑的 hook 不会读到半个文件；写不成就抛给调用方（settings 随之退回 powershell）。
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fsModule.writeFileSync(tmp, want, 'utf8');
    fsModule.renameSync(tmp, file);
  } catch (error) {
    try { fsModule.unlinkSync(tmp); } catch { /* 没写出来 */ }
    throw error;
  }
  return true;
}

module.exports = { RUNNERS, UPLOAD_PREFILTER, hookRunnerName, hookRunner, hookShell, hookCommand, hookEventOf, hookLauncherContent, writeHookLauncher, launcherSafePath, hookDirSafe, electronRunnerUsable };
