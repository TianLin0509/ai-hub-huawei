'use strict';
// 组队命令的固定入口 <Hub 数据目录>/team/hub-team.cmd：用 Hub 自己的程序当 Node 跑 scripts/hub-team.js
// （安装版脚本在 app.asar 里、机器上也不一定装了 Node，同编排员工具的做法）。内容不变就不重写。
// 2026-12-04：.cmd 对多行参数做了兜底（见 commandBody 注释），多行参数要么完整送达、要么报错。
const fs = require('node:fs');
const path = require('node:path');

function commandBody({ nodeExecutable, runAsNode, script }, platform = process.platform) {
  if (platform === 'win32') {
    // cmd 只解析原始命令行的第一行，带换行的参数到 %* 会被截断（只剩第一行，且不报错）。先用延迟展开把完整原文
    // %CMDCMDLINE% 存进 HUB_CMD_RAW（延迟展开能保住换行），再嵌套一层关掉延迟展开，免得 %* 里的 ! 被吃掉；
    // Node 侧（scripts/cmd-argv-guard.js）对照原文：被截断就还原整条，还原不了就报错，绝不静默只送第一行。
    // 路径里的 % 在 .cmd 里会被当变量展开（安装目录名含 % 时路径损坏，#1071），写成 %%。
    const cmdPath = value => String(value).replace(/%/g, '%%');
    return `@echo off\r\nsetlocal EnableDelayedExpansion\r\nset "HUB_CMD_RAW=!CMDCMDLINE!"\r\nsetlocal DisableDelayedExpansion\r\n${runAsNode ? 'set ELECTRON_RUN_AS_NODE=1\r\n' : ''}"${cmdPath(nodeExecutable)}" "${cmdPath(script)}" %*\r\nexit /b %errorlevel%\r\n`;
  }
  return shBody({ nodeExecutable, runAsNode, script });
}

// POSIX sh 入口：Linux/macOS 的 hub.sh，以及 Windows 上给 Git Bash 用的无扩展名 hub（"$@" 原样转交多行参数）。
function shBody({ nodeExecutable, runAsNode, script }) {
  const q = s => `'${String(s).replace(/'/g, "'\\''")}'`;
  return `#!/bin/sh\n${runAsNode ? 'export ELECTRON_RUN_AS_NODE=1\n' : ''}exec ${q(nodeExecutable)} ${q(script)} "$@"\n`;
}

function writeIfChanged(file, body) {
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === body) return file;
  fs.writeFileSync(file, body, { mode: 0o700 });
  return file;
}

function writeTeamCommand(file, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return writeIfChanged(file, commandBody(options));
}

// 会话里直接敲 hub 用的 bin 目录（放到会话 PATH 最前，见 core/session-manager.js _applyHubSessionEnv）：
// 无扩展名 sh 给 Git Bash，.cmd 给 cmd 与 PowerShell（经 PATHEXT 找到）。不放 .ps1：PowerShell 会优先挑 .ps1，
// 执行策略禁脚本时直接报错。多行正文仍建议 --message-file（.cmd 自带截断兜底，见 commandBody）。
function writeCommandBin(binDir, name, options) {
  const platform = options?.platform || process.platform;
  fs.mkdirSync(binDir, { recursive: true });
  writeIfChanged(path.join(binDir, name), shBody(options));
  if (platform === 'win32') writeIfChanged(path.join(binDir, name + '.cmd'), commandBody(options, platform));
  return binDir;
}

module.exports = { commandBody, shBody, writeTeamCommand, writeCommandBin };
