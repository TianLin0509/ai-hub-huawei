'use strict';
// 2026-12-16 Claude Code 在 HUB-H 里提速 ③：结构化（stream-json 卡片）Claude 会话的钩子转发，Hub 收到后一律 202 丢弃
// （main.js「native-protocol-authority」，只有 instructions-loaded 先一步被记忆模块收下），以前每轮仍白起 2 个同步、
// 每次工具调用白起 2 个异步的「外壳 → .cmd → Electron → HTTP」。现在结构化会话带 CLAUDE_HUB_NATIVE_PROTOCOL=1：
//   - 外壳写法（bash / PowerShell）在壳里直接退出，不起 .cmd；instructions-loaded 照常转发；
//   - 转发脚本（js / ps1）兜住老写法的钩子：同样只转发 instructions-loaded；
//   - 终端（PTY）会话、用户自己终端里的 claude、upload-guard / ask-gate 不受影响。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { hookCommand } = require('../core/hook-runner');

const ROOT = path.join(__dirname, '..');
const BASH = { name: 'electron', shell: 'bash' };
const PS = { name: 'electron', shell: 'powershell' };
const RELAY = ['session-start', 'prompt', 'stop', 'stop-failure', 'tool-start', 'tool-complete', 'tool-failed', 'notification', 'permission-request', 'pre-compact'];
const gitBash = process.platform === 'win32'
  ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find(f => fs.existsSync(f)) : null;
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-native-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

// 替身 .cmd：被调用就记一笔（事件名），不连 Hub
function standIn(t) {
  const dir = path.join(tmp(t), 'scripts');
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'calls.txt');
  fs.writeFileSync(path.join(dir, 'standin.js'), `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');`);
  const cmd = path.join(dir, 'session-hub-hook.cmd');
  fs.writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "%~dp0standin.js" %1\r\nexit /b 0\r\n`);
  return { cmd, calls: () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean); } catch { return []; } } };
}
const run = (file, args, env) => new Promise(resolve => {
  const child = spawn(file, args, { env, windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  child.on('error', () => resolve(-1)); child.on('exit', code => resolve(code));
  child.stdin.on('error', () => {}); child.stdin.end('{}');
});
const envWith = extra => { const env = { ...process.env, ...extra }; for (const k of ['CLAUDE_HUB_SESSION_ID', 'CLAUDE_HUB_NATIVE_PROTOCOL', 'CLAUDE_HUB_PORT']) if (!(k in extra)) delete env[k]; return env; };

test('Git Bash 真跑：结构化会话只有 instructions-loaded 进 .cmd，其余在壳里退出；终端会话照旧全转发', { skip: !gitBash && '本机没有 Git Bash' }, async t => {
  const s = standIn(t);
  const file = s.cmd.replace(/\\/g, '\\\\');
  for (const ev of [...RELAY, 'instructions-loaded']) assert.equal(await run(gitBash, ['-c', hookCommand(BASH, file, ev)], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '1' })), 0, ev);
  assert.deepEqual(s.calls(), ['instructions-loaded']);
  for (const ev of ['prompt', 'stop']) await run(gitBash, ['-c', hookCommand(BASH, file, ev)], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-2' }));
  assert.deepEqual(s.calls(), ['instructions-loaded', 'prompt', 'stop'], '终端会话（没有 CLAUDE_HUB_NATIVE_PROTOCOL）照旧');
});

test('PowerShell 真跑（没有 Git Bash 的电脑走这条）：同样只放行 instructions-loaded', { skip: process.platform !== 'win32' }, async t => {
  const s = standIn(t);
  for (const ev of ['prompt', 'stop', 'tool-start', 'instructions-loaded']) {
    assert.equal(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hookCommand(PS, s.cmd, ev)], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '1' })), 0, ev);
  }
  assert.deepEqual(s.calls(), ['instructions-loaded']);
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', hookCommand(PS, s.cmd, 'stop')], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-2' }));
  assert.deepEqual(s.calls(), ['instructions-loaded', 'stop']);
});

test('转发脚本兜底（老写法的钩子直接进脚本）：结构化会话只 POST instructions-loaded；终端会话照旧 POST', async t => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); req.resume(); req.on('end', () => { res.writeHead(202); res.end('{}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const port = String(server.address().port);
  const js = path.join(ROOT, 'scripts', 'session-hub-hook.js');
  for (const ev of ['prompt', 'stop', 'tool-complete', 'instructions-loaded']) await run(process.execPath, [js, ev], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '1', CLAUDE_HUB_PORT: port }));
  assert.deepEqual(seen, ['/api/hook-raw/instructions-loaded']);
  await run(process.execPath, [js, 'stop'], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-2', CLAUDE_HUB_PORT: port }));
  assert.deepEqual(seen, ['/api/hook-raw/instructions-loaded', '/api/hook-raw/stop']);
  if (process.platform === 'win32') {
    const ps1 = path.join(ROOT, 'scripts', 'session-hub-hook.ps1');
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, 'stop'], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '1', CLAUDE_HUB_PORT: port }));
    assert.equal(seen.length, 2, 'ps1 同样不转发');
  }
});

test('结构化会话启动时带上 CLAUDE_HUB_NATIVE_PROTOCOL=1（core/session-manager.js createNativeClaudeDriver），夹具环境不把它覆盖掉', () => {
  const src = fs.readFileSync(path.join(ROOT, 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /const driverEnv = \{ \.\.\.env, CLAUDE_HUB_NATIVE_PROTOCOL: '1' \};/);
  assert.match(src, /new ClaudeNativeSession\(\{ id, kind, cwd, env: driverEnv,/);
  assert.match(src, /env: \{ \.\.\.driverEnv, ELECTRON_RUN_AS_NODE: '1' \}/);
  assert.doesNotMatch(src, /env: \{ \.\.\.env, ELECTRON_RUN_AS_NODE: '1' \}/);
});

// 12-16 Codex 审查 P1：从卡片会话的工具里再启动一个 HUB-H（含隔离测试实例），新实例继承了卡片标记，
// 它的终端会话写入自己的会话号后仍带着标记，钩子全被当成卡片会话跳过（终端靠这些事件记回合、报错、通知）。
test('卡片标记不跨 Hub 实例继承：新 Hub 启动清掉、每个会话的环境也清掉，只有结构化 Claude 自己写入', () => {
  const { buildCleanLaunchEnv } = require('../core/clean-launch-env');
  const inherited = { PATH: 'x', CLAUDE_HUB_SESSION_ID: 'card-1', CLAUDE_HUB_NATIVE_PROTOCOL: '1' };
  const { env, removed } = buildCleanLaunchEnv(inherited);
  assert.equal(env.CLAUDE_HUB_NATIVE_PROTOCOL, undefined, '新 Hub 启动时清掉');
  assert.ok(removed.some(r => r.name === 'CLAUDE_HUB_NATIVE_PROTOCOL'));
  const { scrubParentControlEnv } = require('./helpers/hub-launcher');
  assert.equal(scrubParentControlEnv(inherited).CLAUDE_HUB_NATIVE_PROTOCOL, undefined, '隔离测试实例同样清掉');
  const { buildHubInstanceEnv } = require('../core/hub-instance-launcher');
  assert.equal(buildHubInstanceEnv({ ...inherited, claude_hub_native_protocol: '1' }).claude_hub_native_protocol, undefined, '点「新 Hub」拉起的实例同样清掉（不分大小写）');
  const src = fs.readFileSync(path.join(ROOT, 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /const sessionEnv = \{ \.\.\.process\.env \};[\s\S]{0,1500}key\.toUpperCase\(\) === 'CLAUDE_HUB_NATIVE_PROTOCOL'\) delete sessionEnv\[key\];/, '每个会话的环境先清掉继承值');
});

test('标记按严格等于 1 判断（外壳与转发脚本一致）：手工设成 0 照常转发', async t => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); req.resume(); req.on('end', () => { res.writeHead(202); res.end('{}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); t.after(() => server.close());
  const port = String(server.address().port);
  await run(process.execPath, [path.join(ROOT, 'scripts', 'session-hub-hook.js'), 'stop'], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '0', CLAUDE_HUB_PORT: port }));
  assert.deepEqual(seen, ['/api/hook-raw/stop']);
  if (gitBash) {
    const s = standIn(t);
    await run(gitBash, ['-c', hookCommand(BASH, s.cmd.replace(/\\/g, '\\\\'), 'stop')], envWith({ CLAUDE_HUB_SESSION_ID: 'hub-1', CLAUDE_HUB_NATIVE_PROTOCOL: '0' }));
    assert.deepEqual(s.calls(), ['stop']);
  }
});
