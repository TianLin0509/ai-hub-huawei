'use strict';
// #2668 后续：连接器（mcp）已装过再装，官方市场组件 agentcenter 1.3.6 必问「是否进行差异性更新(保留本地设置的headers/env配置)」
// （--force 也问，inquirer 单选，默认第一项「是」）。Hub 后台装时标准输入关闭，旧代码只能报「要在命令行确认」；
// 新代码给 mcp 送一个回车选默认项，照常装上。其他类型标准输入仍关闭。
// 这里用真子进程（Windows 上经 .cmd → cmd.exe，和 Hub 实际调用同一条路）模拟提问：读到一行就按「是」继续，输入关闭就照 1.3.6 的样子失败。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgcInstaller, launch } = require('../core/skill-plaza/agentcenter-cloud');

const FAKE = String.raw`'use strict';
const fs = require('fs'), path = require('path'), readline = require('readline');
const log = path.join(__dirname, 'stdin-log.txt');
const kind = process.argv[2];
const installed = fs.existsSync(path.join(__dirname, 'installed-' + kind));
if (!installed) { fs.appendFileSync(log, kind + ':no-ask\n'); console.log('✅ 安装成功'); process.exit(0); }
process.stdout.write('? ⚠️您已安装当前mcp,是否进行差异性更新(保留本地设置的headers/env配置)： (Use arrow keys)\n> 是\n  否\n');
const rl = readline.createInterface({ input: process.stdin });
let answered = false;
rl.once('line', l => { answered = true; fs.appendFileSync(log, kind + ':line=' + JSON.stringify(l) + '\n'); console.log('✅ 安装成功'); process.exit(0); });
rl.once('close', () => { if (answered) return; fs.appendFileSync(log, kind + ':closed\n'); console.error('Error [ERR_USE_AFTER_CLOSE]: readline was closed'); process.exit(1); });
`;

function fakeAgc(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-agc-2668b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'fake-agc.js'), FAKE);
  let exe;
  if (process.platform === 'win32') {
    exe = path.join(dir, 'agentcenter.cmd');
    fs.writeFileSync(exe, `@"${process.execPath}" "%~dp0fake-agc.js" %*\r\n`);
  } else {
    exe = path.join(dir, 'agentcenter');
    fs.writeFileSync(exe, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-agc.js" "$@"\n`);
    fs.chmodSync(exe, 0o755);
  }
  const markInstalled = kind => fs.writeFileSync(path.join(dir, 'installed-' + kind), '');
  const stdinLog = () => { try { return fs.readFileSync(path.join(dir, 'stdin-log.txt'), 'utf8'); } catch { return ''; } };
  return { exe, markInstalled, stdinLog };
}

function installer(exe) {
  return new AgcInstaller({ env: process.env, findAgc: () => exe, findNpm: () => '', nodeDir: () => '', refreshNodeDirs: async () => {} });
}
const claude = [{ id: 'claude', present: true }];

test('连接器已装过：后台送回车选默认「是」，照常装上（旧代码在这里报要命令行确认）', async t => {
  const f = fakeAgc(t);
  f.markInstalled('mcp');
  const r = await installer(f.exe).install({ kind: 'mcp', id: 'demo-mcp', targets: claude });
  assert.deepEqual(r.skipped, [], JSON.stringify(r.skipped));
  assert.equal(r.ok, true);
  assert.deepEqual(r.installed, [{ target: 'claude' }]);
  assert.match(f.stdinLog(), /^mcp:line=""$/m, '读到的是一个空行（回车），没有别的输入');
});

test('连接器没装过：不提问，回车没人读，照常装上', async t => {
  const f = fakeAgc(t);
  const r = await installer(f.exe).install({ kind: 'mcp', id: 'demo-mcp', targets: claude });
  assert.equal(r.ok, true);
  assert.match(f.stdinLog(), /^mcp:no-ask$/m);
});

test('技能、扩展、命令行工具：标准输入仍关闭（行为不变），只有连接器送一个回车', async t => {
  const seen = {};
  const a = new AgcInstaller({ env: {}, findAgc: () => 'C:/x/agentcenter.cmd', findNpm: () => '', nodeDir: () => '', refreshNodeDirs: async () => {},
    run: async (cmd, args, o) => { seen[args[0]] = o; return { code: 0, out: '', err: '' }; } });
  for (const kind of ['skill', 'extension', 'cli', 'mcp']) await a.install({ kind, id: 'demo-' + kind, targets: claude });
  for (const kind of ['skill', 'extension', 'cli']) assert.equal(seen[kind].input, undefined, kind + ' 不送输入');
  assert.equal(seen.mcp.input, '\n', '连接器送一个回车');
  assert.equal(launch('/x/agentcenter', ['a'], { spawnImpl: (c, x, o) => o, platform: 'linux' }).stdio[0], 'ignore', '不给 input 时标准输入关闭');
  assert.equal(launch('/x/agentcenter', ['a'], { spawnImpl: (c, x, o) => o, platform: 'linux', input: '\n' }).stdio[0], 'pipe');
  const win = launch('C:/x/agentcenter.cmd', ['a'], { spawnImpl: (c, x, o) => o, platform: 'win32', input: '\n' });
  assert.equal(win.stdio[0], 'pipe', 'Windows 经 cmd.exe 时也把标准输入接上');
  assert.equal(win.windowsHide, true);
});

test('兜底仍在：其他类型遇到提问（输入关闭）照旧给白话原因和手动命令', async t => {
  const f = fakeAgc(t);
  f.markInstalled('skill');
  const r = await installer(f.exe).install({ kind: 'skill', id: 'demo-skill', targets: claude });
  assert.equal(r.ok, false);
  assert.match(r.skipped[0].reason, /命令行.*确认/);
  assert.ok(r.skipped[0].reason.includes('skill add demo-skill --client claudecode -g -f'), r.skipped[0].reason);
  assert.match(f.stdinLog(), /^skill:closed$/m);
});
