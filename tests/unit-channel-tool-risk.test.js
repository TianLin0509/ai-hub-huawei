'use strict';
// 中途被打断的工具「只读」判断（core/channel/tool-risk.js）。误放会让改仓库的命令按安全重做，必须为假。
const test = require('node:test');
const assert = require('node:assert/strict');
const { isReadOnlyTool } = require('../core/channel/tool-risk');
const bash = command => ({ name: 'Bash', input: { command } });

test('git branch 只认列出类用法；删 / 改名 / 新建分支不算只读', () => {
  for (const c of ['git branch', 'git branch -a', 'git branch -r', 'git branch -vv', 'git branch --list', 'git branch --show-current']) assert.equal(isReadOnlyTool(bash(c)), true, c);
  for (const c of ['git branch -D x', 'git branch -m a b', 'git branch new', 'git branch -d x', 'git branch -f x HEAD']) assert.equal(isReadOnlyTool(bash(c)), false, c);
});

test('串联、管道、重定向、子命令、写文件参数一律不算只读', () => {
  for (const c of ['git status && git commit -m x', 'ls; rm a', 'git log | tee a', 'git diff > a', 'cat `x`', 'cat $(x)', 'git diff --output=a', 'git log --output a', 'git commit -m x', 'bash -lc git commit'])
    assert.equal(isReadOnlyTool(bash(c)), false, c);
});

test('git -C 目录、Codex exec_command.cmd、shell argv 的脚本段按内容判断', () => {
  assert.equal(isReadOnlyTool(bash('git -C D:/w status')), false, 'git -C 按保守口径');
  assert.equal(isReadOnlyTool(bash('git -C "D:/my w" log -1')), false);
  assert.equal(isReadOnlyTool(bash('git -C D:/w branch -D x')), false);
  assert.equal(isReadOnlyTool({ name: 'exec_command', input: { cmd: 'git diff' } }), true);
  assert.equal(isReadOnlyTool({ name: 'exec_command', input: { cmd: 'git push' } }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['powershell', '-Command', 'git status'] } }), false, '外壳包脚本一律偏保守（tool-readonly 口径）');
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['C:\\Windows\\pwsh.exe', '-Command', 'git status'] } }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['bash', '-lc', 'git commit -m x'] } }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { command: ['bash', '-lc', 'ls'] } }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: {} }), false, '给不出命令按有副作用');
  assert.equal(isReadOnlyTool({ name: 'Read' }), true);
  assert.equal(isReadOnlyTool({ name: 'x', kind: 'read' }), true);
});

test('写命令清单与多行脚本：一律非只读', () => {
  for (const c of ['git branch -c a b', 'git branch new-feature', 'git branch -u origin/main', 'git branch --set-upstream-to=origin/main',
    'git branch --delete x', 'git branch --move a b', 'git tag -d v1', 'git tag v2', 'git remote rm origin', 'git remote remove origin',
    'git reset --hard HEAD~1', 'git reset HEAD', 'git checkout -- file.js', 'git checkout main', 'git clean -fd', 'git push --force',
    'git stash drop', 'git stash', 'git commit -am x', 'git merge x', 'git rebase main', 'git pull', 'git fetch', 'git restore file.js',
    'git rm a', 'git mv a b', 'git', 'git gc', 'git show-branch', 'git status\nrm -rf x', 'git status\r\ngit push'])
    assert.equal(isReadOnlyTool(bash(c)), false, JSON.stringify(c));
  for (const c of ['git status --short', 'git log --oneline -5', 'git diff HEAD~1', 'git show abc123', 'git rev-parse HEAD', 'ls -la', 'cat README.md'])
    assert.equal(isReadOnlyTool(bash(c)), true, c);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['git', 'branch', '-D', 'x'] } }), false);
  assert.equal(isReadOnlyTool({ name: 'shell', input: { argv: ['git', 'status'] } }), true);
  assert.equal(isReadOnlyTool({ name: 'Bash' }), false);
  assert.equal(isReadOnlyTool({ name: 'mcp__fs__read_file', input: null }), false);
});
