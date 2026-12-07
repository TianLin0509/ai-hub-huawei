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
function hookCommand(runner, scriptPath, arg) {
  if (runner && runner.name === 'electron' && runner.shell === 'cmd') {
    const p = String(scriptPath);
    return /\s/.test(p) ? `cmd /d /c call "${p}" ${arg}` : `${p} ${arg}`;
  }
  if (runner && runner.name === 'electron') {
    if (runner.shell === 'powershell') {
      const p = String(scriptPath).replace(/\\\\/g, '\\').replace(/'/g, "''");
      return `& '${p}' ${arg}; exit $LASTEXITCODE`;
    }
    return `"${scriptPath}" ${arg}`;
  }
  return `${runner.prefix} "${scriptPath}" ${arg}`;
}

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

module.exports = { RUNNERS, hookRunnerName, hookRunner, hookShell, hookCommand, hookEventOf, hookLauncherContent, writeHookLauncher, launcherSafePath, hookDirSafe, electronRunnerUsable };
