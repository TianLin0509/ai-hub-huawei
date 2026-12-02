'use strict';
// 修订 5 B8 只读工具分级的边界：会改仓库的 git 写子命令一律不算只读，拿不准默认非只读。
// 只读 = 被打断后可安全重做、不标「结果不明」；非只读 = 标「结果不明」等人核对。
const test = require('node:test');
const assert = require('node:assert/strict');
const { isReadOnlyTool } = require('../core/channel/tool-readonly');

const bash = command => ({ name: 'Bash', input: { command } });

test('CodeAgent serve titles retain read-only tools without trusting an unknown title', () => {
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Read · README.md' }), true);
  assert.equal(isReadOnlyTool({ kind: 'other', name: 'Read · README.md' }), true);
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Grep · test' }), true);
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Bash · list files', rawInput: { command: 'git status' } }), true);
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Bash · list files', rawInput: { command: 'git commit -am x' } }), false);
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Edit · README.md' }), false);
  assert.equal(isReadOnlyTool({ kind: 'other', title: 'Plugin · Read' }), false);
});

test('DSH explicit read aliases and ACP search remain read-only; unknown tools require review', () => {
  for (const name of ['read_file', 'readFile', 'listDirectory', 'listFiles', 'grepFiles', 'findFiles', 'searchFiles', 'web_fetch']) {
    assert.equal(isReadOnlyTool({ name }), true, name);
  }
  assert.equal(isReadOnlyTool({ kind: 'search', title: 'Search workspace' }), true);
  for (const name of ['apply_patch', 'writeFile', 'run_terminal_command', 'mcp__tool__read_file', 'ReadAndWrite']) {
    assert.equal(isReadOnlyTool({ name, kind: 'other' }), false, name);
  }
});

test('git write subcommands are never read-only (the reported leak: branch -D / -m)', () => {
  for (const command of [
    'git branch -D x', 'git branch -d x', 'git branch -m a b', 'git branch -M a b', 'git branch -c a b', 'git branch new-feature',
    'git branch -u origin/main', 'git branch --set-upstream-to=origin/main', 'git branch --delete x', 'git branch --move a b',
    'git tag -d v1', 'git tag v2', 'git remote rm origin', 'git remote remove origin', 'git reset --hard HEAD~1', 'git reset HEAD',
    'git checkout -- file.js', 'git checkout main', 'git clean -fd', 'git push', 'git push --force', 'git stash drop', 'git stash',
    'git commit -am x', 'git merge x', 'git rebase main', 'git pull', 'git fetch', 'git restore file.js', 'git rm a', 'git mv a b',
    'git diff --output=out.patch', 'git log --output out.txt', 'git', 'git gc',
  ]) assert.equal(isReadOnlyTool(bash(command)), false, command);
});

test('git view commands stay read-only', () => {
  for (const command of ['git status', 'git status --short', 'git log --oneline -5', 'git diff HEAD~1', 'git show abc123', 'git rev-parse HEAD',
    'git branch', 'git branch -a', 'git branch -vv', 'git branch --show-current', 'git branch --list'])
    assert.equal(isReadOnlyTool(bash(command)), true, command);
});

test('the 14 probe cases', () => {
  const cases = [
    [bash('git branch -D x'), false], [bash('git branch'), true], [bash('git status && rm -rf x'), false], [bash('echo $(whoami)'), false],
    [bash('git -C D:/w status'), false], [{ name: 'exec_command', input: { cmd: 'git diff' } }, true],
    [{ name: 'shell', input: { command: ['bash', '-lc', 'git commit -am x'] } }, false],
    [{ name: 'shell', input: { command: ['powershell', '-Command', 'git status'] } }, false],
    [{ name: 'mcp__fs__read_file', input: null }, false], [bash('cat a | tee b'), false], [bash('git log > out.txt'), false],
    [bash('git branch -m a b'), false], [bash('git status; rm x'), false], [bash('cat `rm x`'), false],
  ];
  // git -C 与 exec_command 的 cmd 在合并成一份判断时一并认得（Claude 记录尾部原本就认 git -C）；powershell argv 仍偏保守判非只读。
  for (const [tool, expected] of cases) assert.equal(isReadOnlyTool(tool), expected, JSON.stringify(tool));
});

test('multi-line scripts and other shells are not read-only; plain viewers and read tools are', () => {
  assert.equal(isReadOnlyTool(bash('git status\nrm -rf x')), false);
  assert.equal(isReadOnlyTool(bash('ls -la')), true);
  assert.equal(isReadOnlyTool(bash('cat README.md')), true);
  assert.equal(isReadOnlyTool({ name: 'Read' }), true);
  assert.equal(isReadOnlyTool({ name: 'x', kind: 'search' }), true);
  assert.equal(isReadOnlyTool({ name: 'Bash' }), false, '看不到命令按有副作用');
  assert.equal(isReadOnlyTool({ name: 'Edit' }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['git', 'branch', '-D', 'x'] } }), false, 'Codex argv 形式同样拦下');
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['git', 'status'] } }), true);
});

test('含换行、分号、&&、管道、重定向的整段一律非只读；git -C 按保守', () => {
  for (const c of ['git status\nrm -rf x', 'git status\r\nrm -rf x', 'git status; rm x', 'git status && rm x', 'git log | sh', 'cat a > b', 'git -C D:/w status', 'git -C "D:/my w" log -1'])
    assert.equal(isReadOnlyTool(bash(c)), false, JSON.stringify(c));
  assert.equal(isReadOnlyTool(bash('git status')), true);
});
