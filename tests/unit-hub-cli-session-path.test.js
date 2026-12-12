'use strict';
// 会话里直接敲 hub（不写路径）：main.js 写 <数据目录>/team/bin（无扩展名 sh + hub.cmd），
// session-manager _applyHubSessionEnv 把它放到会话 PATH 最前（结构化与终端会话同走这里）。以前只注入 CLAUDE_HUB_CLI，裸敲 hub 报 127。
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-path-'));
process.env.CLAUDE_HUB_DATA_DIR = DATA;
const { SessionManager } = require('../core/session-manager.js');
const shim = require('../main/team/command-shim');
test.after(() => fs.rmSync(DATA, { recursive: true, force: true }));

const cli = path.join(DATA, 'team', process.platform === 'win32' ? 'hub.cmd' : 'hub.sh');
const bin = path.join(DATA, 'team', 'bin');
const apply = (env, self = {}) => { SessionManager.prototype._applyHubSessionEnv.call(self, env, 'sid-1'); return env; };
const pathKey = env => Object.keys(env).filter(k => k.toUpperCase() === 'PATH');

test('没有 hub 入口时不给 CLAUDE_HUB_CLI，也不动 PATH', () => {
  const env = apply({ Path: 'C:/x', CLAUDE_HUB_CLI: 'stale' });
  assert.equal(env.CLAUDE_HUB_CLI, undefined);
  assert.equal(env.Path, 'C:/x');
});

test('有 hub 入口和 bin：bin 放到 PATH 最前，沿用原来的键名，不重复加', () => {
  shim.writeCommandBin(bin, 'hub', { nodeExecutable: process.execPath, runAsNode: true, script: path.join(DATA, 'x.js') });
  const self = { hubCliCommand: cli, hubCliBin: bin };
  const env = apply({ Path: ['C:/a', 'C:/b'].join(path.delimiter) }, self);
  assert.equal(env.CLAUDE_HUB_CLI, cli);
  assert.deepEqual(pathKey(env), ['Path'], '不新建第二个 PATH 键');
  assert.equal(env.Path.split(path.delimiter)[0], bin);
  assert.deepEqual(env.Path.split(path.delimiter).slice(1), ['C:/a', 'C:/b']);
  const again = apply({ ...env }, self);
  assert.equal(again.Path.split(path.delimiter).filter(p => p === bin).length, 1);
});

test('只补身份变量的小环境（没有 PATH）不凭空造 PATH；bin 没写好时 PATH 不变', () => {
  const small = apply({}, { hubCliCommand: cli, hubCliBin: bin });
  assert.equal(small.CLAUDE_HUB_CLI, cli);
  assert.deepEqual(pathKey(small), []);
  const missing = path.join(DATA, 'nobin');
  const env = apply({ PATH: 'C:/a' }, { hubCliCommand: cli, hubCliBin: missing });
  assert.equal(env.PATH, 'C:/a');
});

test('bin 目录：Windows 上写无扩展名 sh 和 hub.cmd，不写 .ps1；其他平台只写 sh', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-bin-'));
  const opts = { nodeExecutable: '/usr/bin/node', runAsNode: false, script: '/opt/hub/scripts/hub.js' };
  shim.writeCommandBin(path.join(d, 'w'), 'hub', { ...opts, platform: 'win32' });
  shim.writeCommandBin(path.join(d, 'l'), 'hub', { ...opts, platform: 'linux' });
  assert.deepEqual(fs.readdirSync(path.join(d, 'w')).sort(), ['hub', 'hub.cmd']);
  assert.deepEqual(fs.readdirSync(path.join(d, 'l')), ['hub']);
  // Windows 的 Git Bash 入口首行是「:」不是 shebang（C24：避免 MSYS exec 断开认领用的父进程链），Linux 照旧。
  assert.match(fs.readFileSync(path.join(d, 'w', 'hub'), 'utf8'), /^:\nexec .*"\$@"\n$/s);
  assert.match(fs.readFileSync(path.join(d, 'l', 'hub'), 'utf8'), /^#!\/bin\/sh\n.*"\$@"\n$/s);
  assert.match(fs.readFileSync(path.join(d, 'w', 'hub.cmd'), 'utf8'), /HUB_CMD_RAW=!CMDCMDLINE!/);
  fs.rmSync(d, { recursive: true, force: true });
});

function gitBash() {
  const candidates = [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git', 'bin', 'bash.exe'), 'C:/Program Files/Git/bin/bash.exe'];
  return candidates.find(p => fs.existsSync(p)) || null;
}

test('真实执行：Git Bash 与 PowerShell 里裸敲 hub 都能找到并原样转交参数', { skip: (process.platform !== 'win32' || !gitBash()) && '只在有 Git Bash 的 Windows 上跑' }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-real-'));
  const echo = path.join(d, 'echo.js');
  fs.writeFileSync(echo, "require('fs').writeFileSync(process.env.SHIM_OUT, JSON.stringify(process.argv.slice(2)), 'utf8');\n");
  const b = path.join(d, 'bin');
  shim.writeCommandBin(b, 'hub', { nodeExecutable: process.execPath, runAsNode: true, script: echo, platform: 'win32' });
  // 同真实会话：Hub 给的是 Windows 风格的 Path（分号分隔），Git Bash 启动时自己换成 /d/… 形式。
  const env = apply({ ...process.env }, { hubCliCommand: cli, hubCliBin: b });
  const out1 = path.join(d, 'bash.json');
  const r1 = spawnSync(gitBash(), ['-c', 'hub session send --to abc --message-file x.md'], { env: { ...env, SHIM_OUT: out1 }, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(r1.status, 0, r1.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out1, 'utf8')), ['session', 'send', '--to', 'abc', '--message-file', 'x.md']);
  const out2 = path.join(d, 'ps.json');
  const r2 = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'hub session read --id abc; exit $LASTEXITCODE'],
    { env: { ...env, SHIM_OUT: out2 }, windowsHide: true, encoding: 'utf8', timeout: 60000 });
  assert.equal(r2.status, 0, r2.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(out2, 'utf8')), ['session', 'read', '--id', 'abc']);
  fs.rmSync(d, { recursive: true, force: true });
});
