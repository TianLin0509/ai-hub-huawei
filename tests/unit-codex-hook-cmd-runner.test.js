'use strict';
// Codex 的 hook 改走 Hub 自带 Electron 的 .cmd 入口（2026-12-07，以前每个事件冷起一个 powershell.exe）。
// 2026-12-07 用真实 Codex 0.171 探针实测它的执行方式：把 hooks.json 的命令按引号规则拆成「程序 + 参数」直接启动，
// 程序是 .cmd 时由 cmd.exe /c ""程序" 参数" 执行（%cmdcmdline% 原样记下）；程序这一段带引号就启动失败。
// 这里按同样的方式真实执行生成的命令（目录含空格、中文、括号），也按 COMSPEC /c 执行一遍；
// 入口 .cmd → session-hub-hook.js 真把 hook 转发到本机模拟的 Hub 接口；并核对旧的 .ps1 条目被换成新写法、信任 hash 跟着重算。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const integration = require('../core/codex-hook-integration');
const hookRunner = require('../core/hook-runner');

const ELECTRON_RUNNER = { name: 'electron', ...hookRunner.RUNNERS.electron, shell: 'cmd' };
const quiet = { log() {}, warn() {} };

function tmpHome(t, name) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-codex-hook-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, name);
  fs.mkdirSync(home, { recursive: true });
  return home;
}

// 按引号规则拆成程序 + 参数（Codex 的做法；我们生成的命令里没有转义引号）。
function splitCommand(command) {
  const out = [];
  for (const m of String(command).matchAll(/"([^"]*)"|(\S+)/g)) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}
// mode：'codex' = 拆开直接启动（.cmd 程序经 cmd.exe /c ""程序" 参数"，与实测记录一致）；
//       'comspec' = COMSPEC /c 原样拼接；'comspec-quoted' = COMSPEC /c 且按 C 运行库规则整体加引号。
function launchSpec(command, mode) {
  const comspec = process.env.COMSPEC || 'cmd.exe';
  if (mode === 'comspec') return [comspec, ['/c', command], { windowsVerbatimArguments: true }];
  if (mode === 'comspec-quoted') return [comspec, ['/c', command], {}];
  const [program, ...args] = splitCommand(command);
  if (/\.(cmd|bat)$/i.test(program)) return [comspec, ['/c', `""${program}" ${args.join(' ')}"`], { windowsVerbatimArguments: true }];
  return [program, args, {}];
}
function runCmd(command, { mode, env, input }) {
  const [file, args, extra] = launchSpec(command, mode);
  return new Promise(resolve => {
    const child = spawn(file, args, { env, windowsHide: true, ...extra });
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });
    child.stdout.resume();
    child.on('error', error => resolve({ code: -1, stderr: error.message }));
    child.on('close', code => resolve({ code, stderr }));
    child.stdin.end(input);
  });
}

async function fakeHub(t) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => { seen.push({ url: req.url, session: req.headers['x-hub-session'], body: Buffer.concat(chunks).toString('utf8') }); res.end('{}'); });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { seen, port: server.address().port };
}

test('命令写法：路径无空白直接写 <路径> <事件>；有空白写 cmd /d /c call "<路径>" <事件>；hookArg 都认得出事件', () => {
  const spaced = hookRunner.hookCommand(ELECTRON_RUNNER, 'C:\\Users\\a b\\x (1)\\hub-scripts\\session-hub-hook.cmd', 'tool-start');
  assert.equal(spaced, 'cmd /d /c call "C:\\Users\\a b\\x (1)\\hub-scripts\\session-hub-hook.cmd" tool-start');
  assert.equal(integration.hookArg(spaced), 'tool-start');
  const plain = hookRunner.hookCommand(ELECTRON_RUNNER, 'C:\\h\\hub-scripts\\session-hub-hook.cmd', 'stop');
  assert.equal(plain, 'C:\\h\\hub-scripts\\session-hub-hook.cmd stop');
  assert.equal(integration.hookArg(plain), 'stop');
});

test('无空白但含 ( ) , ; 的目录：真实 Codex 里 .cmd 的各种写法都启动失败，整条退回 powershell（与改动前一致）', t => {
  const home = tmpHome(t, 'codexhome(1);a,b');
  const r = integration.ensureCodexHookIntegration({ codexHome: home, runner: ELECTRON_RUNNER, logger: quiet,
    sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.ps1') });
  assert.deepEqual(r.errors, []);
  assert.equal(r.runner, 'powershell');
  const hooks = JSON.parse(fs.readFileSync(path.join(fs.realpathSync.native(home), 'hooks.json'), 'utf8')).hooks;
  assert.match(hooks.Stop[0].hooks[0].command, /^powershell .*session-hub-hook\.ps1" stop$/);
  const spacedHome = tmpHome(t, 'codex home (1);a');
  const r2 = integration.ensureCodexHookIntegration({ codexHome: spacedHome, runner: ELECTRON_RUNNER, logger: quiet,
    sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.js') });
  assert.equal(r2.runner, 'electron', '有空白时仍用 .cmd（call 写法整段加引号）');
});

for (const name of ['codexhome', 'codexhome=1', 'codex home 中文 (x86)']) {
  test(`真实执行（目录「${name}」）：按 Codex 的方式和 COMSPEC /c 都退出 0，hook 真转发到 Hub`, { skip: process.platform !== 'win32' }, async t => {
    const home = tmpHome(t, name);
    const r = integration.ensureCodexHookIntegration({ codexHome: home, runner: ELECTRON_RUNNER, logger: quiet,
      sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.js') });
    assert.deepEqual(r.errors, []);
    assert.equal(r.runner, 'electron');
    const dir = path.join(fs.realpathSync.native(home), 'hub-scripts');
    for (const f of ['session-hub-hook.cmd', 'session-hub-hook.js', 'session-hub-hook.ps1']) assert.ok(fs.existsSync(path.join(dir, f)), f);
    const hooks = JSON.parse(fs.readFileSync(path.join(fs.realpathSync.native(home), 'hooks.json'), 'utf8')).hooks;
    const spaced = /\s/.test(dir);
    // 同步执行一遍（不在 Hub 会话里，hook 立即退出 0）：确认命令本身能被 cmd.exe 启动并正常退出。
    const command0 = hooks.Stop[0].hooks[0].command;
    const [syncFile, syncArgs, syncExtra] = launchSpec(command0, 'codex');
    const sync = spawnSync(syncFile, syncArgs, { input: '{}', encoding: 'utf8', windowsHide: true, ...syncExtra,
      env: { ...process.env, CLAUDE_HUB_SESSION_ID: '' } });
    assert.equal(sync.status, 0, sync.stderr);
    const hub = await fakeHub(t);
    const env = { ...process.env, CLAUDE_HUB_SESSION_ID: 'sess-1', CLAUDE_HUB_PORT: String(hub.port), CLAUDE_HUB_TOKEN: 't' };
    // 路径无空白的写法不带引号，C 运行库整体加引号的拼法也能跑；有空白的写法靠参数里的引号，只验 Codex 实际用的两种。
    // = 在 Codex 的执行方式下没问题（实测），但外面直接套 COMSPEC /c 时 cmd 会在 = 处断开，这种目录只验 Codex 的方式。
    const modes = spaced ? ['codex', 'comspec'] : /=/.test(dir) ? ['codex'] : ['codex', 'comspec', 'comspec-quoted'];
    for (const [eventName, , arg] of integration.HUB_CODEX_HOOKS) {
      const command = hooks[eventName][0].hooks[0].command;
      assert.match(command, spaced ? /^cmd \/d \/c call ".*session-hub-hook\.cmd" / : /^[^"\s]+session-hub-hook\.cmd /);
      for (const mode of modes) {
        const before = hub.seen.length;
        const out = await runCmd(command, { mode, env, input: JSON.stringify({ hook_event_name: eventName, n: arg }) });
        assert.equal(out.code, 0, `${eventName} ${mode}：${out.stderr}`);
        assert.equal(hub.seen.length, before + 1, `${eventName} ${mode} 转发到 Hub`);
        const last = hub.seen[hub.seen.length - 1];
        assert.equal(last.url, `/api/hook-raw/${arg}`);
        assert.equal(last.session, 'sess-1');
        assert.equal(JSON.parse(last.body).hook_event_name, eventName);
      }
    }
  });
}

test('退出码原样交回：两种写法下入口返回 2（拒绝工具）时 Codex 拿到的也是 2', { skip: process.platform !== 'win32' }, async t => {
  for (const name of ['exit2', 'exit 2 dir', 'exit 2 (1);a']) {
    const home = fs.realpathSync.native(tmpHome(t, name));
    const file = path.join(home, 'hub-scripts', 'session-hub-hook.cmd');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '@echo off\r\nexit /b 2\r\n');
    const command = hookRunner.hookCommand(ELECTRON_RUNNER, file, 'ask-gate');
    const out = await runCmd(command, { mode: 'codex', env: process.env, input: '{}' });
    assert.equal(out.code, 2, `${name}: ${command}`);
  }
});

test('升级：本目录旧的 .ps1 条目就地换成 .cmd 写法，信任 hash 跟着重算；别处部署的同名条目和用户自己的 hook 原样保留', t => {
  const home = fs.realpathSync.native(tmpHome(t, 'up grade'));
  const psRunner = hookRunner.hookRunner({ CLAUDE_HUB_HOOK_RUNNER: 'powershell' });
  const oldTarget = path.join(home, 'hub-scripts', 'session-hub-hook.ps1');
  const old = integration.mergeHubCodexHooks({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine', timeout: 3 }] }] } }, oldTarget, psRunner).hooksFile;
  old.hooks.PreToolUse.unshift({ hooks: [{ type: 'command', command: 'powershell -File "D:\\elsewhere\\session-hub-hook.ps1" tool-use', timeout: 5 }] });
  fs.writeFileSync(path.join(home, 'hooks.json'), JSON.stringify(old, null, 2));
  // 先按旧写法信任一遍（等价于旧版本 Hub 写下的 config.toml）。
  integration.ensureCodexHookIntegration({ codexHome: home, runner: psRunner, logger: quiet, sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.ps1') });
  const r = integration.ensureCodexHookIntegration({ codexHome: home, runner: ELECTRON_RUNNER, logger: quiet, sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.js') });
  assert.deepEqual(r.errors, []);
  assert.equal(r.hooksChanged, true);
  assert.equal(r.trustChanged, true);
  const hooks = JSON.parse(fs.readFileSync(path.join(home, 'hooks.json'), 'utf8')).hooks;
  const all = Object.values(hooks).flat().flatMap(g => g.hooks.map(h => h.command));
  assert.equal(all.filter(c => c.includes(path.join(home, 'hub-scripts', 'session-hub-hook.ps1'))).length, 0, '本目录的 .ps1 条目都换掉了');
  assert.ok(all.includes('echo mine'));
  assert.ok(all.includes('powershell -File "D:\\elsewhere\\session-hub-hook.ps1" tool-use'));
  for (const [eventName] of integration.HUB_CODEX_HOOKS) {
    assert.equal(hooks[eventName].filter(g => g.hooks.some(h => /session-hub-hook\.cmd"? /.test(h.command))).length, 1, `${eventName} 只有一条新写法`);
  }
  const config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
  hooks.SessionStart.forEach((group, gi) => group.hooks.forEach((handler, hi) => {
    const hash = integration.codexHookTrustHash('session_start', undefined, handler);
    const key = `${path.join(home, 'hooks.json')}:session_start:${gi}:${hi}`;
    assert.ok(config.includes(`trusted_hash = "${hash}"`), '新写法的 hash 已写进 config.toml');
    assert.ok(config.includes(JSON.stringify(key).slice(1, -1).replace(/\\\\/g, '\\')) || config.includes(key.replace(/\\/g, '\\\\')), '信任键在');
  }));
  // 再跑一次：幂等，不再改动。
  const again = integration.ensureCodexHookIntegration({ codexHome: home, runner: ELECTRON_RUNNER, logger: quiet, sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.js') });
  assert.equal(again.hooksChanged, false);
  assert.equal(again.trustChanged, false);
});

test('hub-scripts 目录含 cmd 会改写的字符（如 %）：整条退回 powershell，不写 .cmd 命令', t => {
  const home = tmpHome(t, 'pct%home');
  const r = integration.ensureCodexHookIntegration({ codexHome: home, runner: ELECTRON_RUNNER, logger: quiet,
    sourceScript: path.join(ROOT, 'scripts', 'session-hub-hook.ps1') });
  assert.equal(r.runner, 'powershell');
  const hooks = JSON.parse(fs.readFileSync(path.join(fs.realpathSync.native(home), 'hooks.json'), 'utf8')).hooks;
  assert.match(hooks.Stop[0].hooks[0].command, /^powershell .*session-hub-hook\.ps1" stop$/);
});
