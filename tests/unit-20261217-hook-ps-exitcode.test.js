'use strict';
// hook 的 PowerShell / Python 跑法（core/hook-runner.js RUNNERS.powershell / python，入口 .cmd 用不了时退回）在 PowerShell 外壳里丢退出码（2026-12-17）。
// CLI（Claude Code、CodeAgent）机器上没有 Git Bash 时用 PowerShell 执行 hook；命令末尾是外部程序时 PowerShell 以退出码 1 结束，
// 脚本给的 2（拒绝）丢了，upload-guard、ask-gate 拦不住。绿区真机（CodeAgent，无 Git Bash）三次探针：这种写法的 upload-guard 全没拦住。
// 旧代码：下面第 1、2 个用例失败（命令不带「; exit $LASTEXITCODE」，PowerShell 里跑出来是 1）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const runner = require('../core/hook-runner');

const RUNNERS = [{ name: 'powershell', ...runner.RUNNERS.powershell }, { name: 'python', ...runner.RUNNERS.python }];

test('会拒绝的两条（upload-guard、ask-gate）在 PowerShell / Python 跑法里末尾交回退出码；其余事件写法不变；事件名照样认得出', () => {
  for (const r of RUNNERS) {
    for (const arg of ['upload-guard', 'ask-gate']) {
      const cmd = runner.hookCommand(r, 'C:\\\\h\\\\session-hub-hook.x', arg);
      assert.ok(cmd.endsWith(`${arg}; exit $LASTEXITCODE`), `${r.name} ${arg}: ${cmd}`);
      assert.equal(runner.hookEventOf(cmd), arg);
    }
    for (const arg of ['stop', 'prompt', 'tool-start', 'session-start', 'instructions-loaded']) {
      assert.equal(runner.hookCommand(r, 'C:\\\\h\\\\x', arg), `${r.prefix} "C:\\\\h\\\\x" ${arg}`, `${r.name} ${arg} 不变`);
    }
  }
});

// 真跑一遍：脚本以退出码 2 结束，经 PowerShell 外壳执行这条 hook 命令，整条命令的退出码必须仍是 2（CLI 只认 2 为拒绝）。
test('真跑：PowerShell 外壳执行 PowerShell 跑法的 upload-guard，脚本的退出码 2 原样交回（旧写法得到 1）', { skip: process.platform !== 'win32' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-exit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ps1 = path.join(dir, 'session-hub-hook.ps1');
  fs.writeFileSync(ps1, "param([string]$HookEvent)\r\nif ($HookEvent -eq 'upload-guard') { [Console]::Error.Write('Refused by AI Hub: test'); exit 2 }\r\nexit 0\r\n");
  // 写进 settings.json 前的路径是反斜杠双写的（core/claude-hook-integration.js），这里照样。
  const command = runner.hookCommand({ name: 'powershell', ...runner.RUNNERS.powershell }, ps1.replace(/\\/g, '\\\\'), 'upload-guard');
  const ps = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(ps.status, 2, `PowerShell 外壳：${command}\n${ps.stderr}`);
  const pass = runner.hookCommand({ name: 'powershell', ...runner.RUNNERS.powershell }, ps1.replace(/\\/g, '\\\\'), 'stop');
  assert.equal(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', pass], { windowsHide: true, timeout: 60000 }).status, 0, '放行仍是 0');
  // 有 Git Bash 时 bash 外壳同样交回 2（$LASTEXITCODE 为空，exit 交回上一条的退出码）。
  const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f));
  if (bash) assert.equal(spawnSync(bash, ['-c', command], { encoding: 'utf8', windowsHide: true, timeout: 60000 }).status, 2, 'bash 外壳');
});

test('老配置里没带交回退出码的 upload-guard 条目，Hub 核对时原地换成新写法（别人的条目不动）', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-migrate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const prev = process.env.CLAUDE_HUB_HOOK_RUNNER;
  process.env.CLAUDE_HUB_HOOK_RUNNER = 'powershell';
  t.after(() => { if (prev === undefined) delete process.env.CLAUDE_HUB_HOOK_RUNNER; else process.env.CLAUDE_HUB_HOOK_RUNNER = prev; });
  const { ensureManagedSettings } = require('../core/claude-hook-integration');
  const matcher = 'Bash|PowerShell|Shell|WebFetch|Execute|RunCommand|run_shell_command';
  const script = path.join(dir, 'scripts', 'session-hub-hook.ps1').replace(/\\/g, '\\\\');
  const old = `${runner.RUNNERS.powershell.prefix} "${script}" upload-guard`;
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command: old, timeout: 20 }, { type: 'command', command: 'someone-else.exe' }] }] } }));
  const r = ensureManagedSettings(dir, { logger: { warn() {}, log() {} }, egressGateMatcher: matcher, manageStatusLine: false, managePermissionMode: false });
  assert.deepEqual(r.errors || [], []);
  const groups = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).hooks.PreToolUse.filter(g => g.matcher === matcher);
  const cmds = groups.flatMap(g => g.hooks.map(h => h.command));
  assert.ok(cmds.includes(`${old}; exit $LASTEXITCODE`), cmds.join('\n'));
  assert.ok(!cmds.includes(old));
  assert.ok(cmds.includes('someone-else.exe'));
});
