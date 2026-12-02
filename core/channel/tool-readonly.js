'use strict';
// 修订 5 B8：交接时停在半路的工具，哪些算「只读」——重做一遍没有副作用，不标「结果不明」、不弹卡、不阻塞自动来源。
// 三家共用这一份判断（控制器、Claude 记录尾部、Codex 记录尾部都引它），不 require 任何别的模块，无依赖环。
//
// 输入：{name, input?, kind?, title?, rawInput?}
//   name  工具名（Claude: Read/Grep/Bash…；Codex: read_file/shell/exec_command…；ACP: 任意）
//   input 工具入参：Bash/PowerShell 的 {command}，Codex shell 的 {command|cmd|argv}
//   kind  ACP tool_call.kind（read/search/fetch/think 视为只读）
// 原则：拿不准一律按「有副作用」处理（宁可多标一次结果不明）。

const READ_ONLY_TOOLS = new Set([
  // Claude Code
  'read', 'grep', 'glob', 'ls', 'webfetch', 'websearch', 'notebookread', 'todoread',
  'listmcpresourcestool', 'readmcpresourcetool', 'toolsearch',
  // Codex
  'read_file', 'list_dir', 'grep_files', 'find_files', 'search_files', 'view_image', 'web_search',
  // 其他 / ACP 常见名
  'list_directory', 'grep_search', 'file_search', 'view_file', 'find_by_name', 'view', 'read_many_files', 'list_files', 'glob_files',
  // DSH / ACP 的文件读取、目录枚举、搜索工具别名。
  'readfile', 'listdirectory', 'listfiles', 'grepfiles', 'findfiles', 'searchfiles', 'web_fetch',
]);
const READ_ONLY_ACP_KINDS = new Set(['read', 'search', 'fetch', 'think']);
const SHELL_TOOLS = new Set(['bash', 'shell', 'powershell', 'run_command', 'exec_command', 'local_shell']);

// 非 git 的只读命令：列目录、看文件、数行数。
const READ_ONLY_SHELL = /^\s*(ls|dir|pwd|cat|type|head|tail|wc|get-childitem)(\s|$)/i;
// git 只认查看类子命令；带上写参数（diff/log --output 写文件）不算。
const GIT_VIEW = new Set(['status', 'log', 'diff', 'show', 'rev-parse']);
// git branch 只有「列出 / 显示当前」才是只读；-d/-D/-m/-M/-c/-C/-u/--set-upstream、带分支名（新建）都会改仓库。
const GIT_BRANCH_LIST_FLAGS = new Set(['-a', '-r', '-v', '-vv', '--all', '--remotes', '--verbose', '--list', '--show-current', '--no-color', '--color']);
// 命令串联、管道、重定向、命令替换、多行脚本、PowerShell 的括号求值 / 脚本块 / 数组子表达式
// （`cat (Remove-Item x)`、`Get-ChildItem @(rm x)` 会先执行括号里的命令）：一律不算只读。
const UNSAFE = /[;&|><`\r\n(){}]|\$\(|@\(/;

function isReadOnlyGit(cmd) {
  const tokens = cmd.trim().split(/\s+/);
  if (!tokens.length || tokens[0].toLowerCase() !== 'git') return false;
  const i = 1;
  // git -C <目录> 一律按有副作用（保守口径）。
  if (tokens[i] === '-C') return false;
  const sub = String(tokens[i] || '').toLowerCase(), rest = tokens.slice(i + 1);
  if (!sub) return false;
  if (GIT_VIEW.has(sub)) return !rest.some(t => /^--output(=|$)/i.test(t));
  if (sub === 'branch') return rest.every(t => GIT_BRANCH_LIST_FLAGS.has(t.toLowerCase()));
  return false;
}

function isReadOnlyCommand(command) {
  const cmd = String(command || '').trim();
  if (!cmd || UNSAFE.test(cmd)) return false;
  return /^git(\s|$)/i.test(cmd) ? isReadOnlyGit(cmd) : READ_ONLY_SHELL.test(cmd);
}

function shellCommandOf(tool) {
  const input = tool?.input || tool?.rawInput || {};
  if (typeof input.command === 'string') return input.command;
  if (typeof input.cmd === 'string') return input.cmd;
  const argv = Array.isArray(input.argv) ? input.argv : Array.isArray(input.command) ? input.command : null;
  if (argv) return argv.join(' ');
  return typeof tool?.command === 'string' ? tool.command : '';
}

/** 停在半路的这个工具重做一遍安全吗。 */
function isReadOnlyTool(tool) {
  // CodeAgent serve 通过 ACP title 传递工具名与可选的参数预览，kind 是 other。
  const label = tool?.name || tool?.title;
  const name = typeof label === 'string'
    ? (tool.kind === 'other' ? label.split(' · ', 1)[0] : label).toLowerCase() : '';
  if (!name && !tool?.kind) return false;
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (READ_ONLY_ACP_KINDS.has(String(tool?.kind || '').toLowerCase())) return true;
  if (SHELL_TOOLS.has(name)) return isReadOnlyCommand(shellCommandOf(tool));
  return false;
}

module.exports = { isReadOnlyTool, isReadOnlyCommand, isReadOnlyGit, READ_ONLY_TOOLS };
