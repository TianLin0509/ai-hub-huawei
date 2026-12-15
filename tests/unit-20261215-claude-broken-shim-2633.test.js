'use strict';
// #2633：npm 装的 Claude Code 坏了——claude.cmd 命令壳还在，但它转发的 claude.exe 不在。
// ① 选程序时跳过这种坏壳，有可用的就用可用的；② 只剩坏壳时不再起一个必然失败的 PowerShell，给出重装提示；
// ③ 反馈脱敏不把 npm 壳展开出的双反斜杠（npm\\node_modules）误当成第二条网络路径。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

function loadSessionManager() {
  const Module = require('node:module'), load = Module._load;
  Module._load = function (id, ...args) {
    if (id === 'node-pty') return { spawn() { throw new Error('No real CLI in unit tests'); } };
    return load.call(this, id, ...args);
  };
  try { return require('../core/session-manager'); } finally { Module._load = load; }
}

// npm 为 Claude Code 2.1.x 生成的命令壳（%dp0% 自带结尾反斜杠）。
const NPM_SHIM = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*', '',
].join('\r\n');

function sandbox(t, { good }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-broken-shim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appData = path.join(root, 'AppData', 'Roaming');
  const npm = path.join(appData, 'npm');
  fs.mkdirSync(npm, { recursive: true });
  fs.writeFileSync(path.join(npm, 'claude.cmd'), NPM_SHIM); // 转发目标 claude.exe 故意不建
  const local = path.join(root, '.local', 'bin');
  if (good) {
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(path.join(local, 'claude.exe'), Buffer.from('MZ-native'));
  }
  const env = { USERPROFILE: root, HOME: root, APPDATA: appData, PATH: npm, AI_HUB_CLI_TOOLS_DIR: path.join(root, 'tools') };
  return { root, npm, local, env };
}

test('① 坏的 npm 命令壳排在前面时，选后面可用的 ~\\.local\\bin\\claude.exe', t => {
  const sb = sandbox(t, { good: true });
  assert.equal(require('../core/community-setup').findCommand('claude', sb.env, 'win32'), path.join(sb.local, 'claude.exe'));
  const { _private } = loadSessionManager();
  assert.equal(_private.claudePtyExecutable(sb.env, 'win32'), path.join(sb.local, 'claude.exe'));
});

test('② 只剩坏的命令壳：首页不算已安装，PTY 启动给重装提示而不是起一个必然失败的命令', t => {
  const sb = sandbox(t, { good: false });
  assert.equal(require('../core/community-setup').findCommand('claude', sb.env, 'win32'), null);
  const { _private } = loadSessionManager();
  assert.throws(() => _private.claudePtyExecutable(sb.env, 'win32'), err => err.code === 'CLAUDE_INSTALL_BROKEN' && /安装不完整/.test(err.message));
});

