'use strict';
// 远程 CodeAgent（SSH 试点）：参数拼装、预检错误分类、拉起与转发、断线自动重连一次与终态、关闭清理。
// 远端用替身：假 ssh（tests/fixtures/ssh-fake）在本机开 -L 转发，用 Git Bash 执行远端命令；远端 codeagent 是仓库里的假 serve。
// 没有 Git Bash 的机器跳过需要「远端」的用例，纯函数用例照跑。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const remote = require('../core/codeagent-remote-host');
const serve = require('../core/codeagent-serve');
const runMode = require('../core/codeagent-run-mode');

const SSH_FAKE = path.join(__dirname, 'fixtures', 'ssh-fake', 'ssh-fake.js');
const SERVE_FAKE = path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js');
const BASH = process.env.FAKE_SSH_SHELL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash');
const hasBash = fs.existsSync(BASH);
const posix = p => p.split(path.sep).join('/');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await wait(100); }
  throw new Error('超时：' + label);
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function fakeRemote(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-ca-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, 'proj dir'));
  const serveLog = path.join(root, 'serve.log');
  fs.writeFileSync(path.join(bin, 'codeagent'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "CodeAgent 1.2615.02.03"; exit 0; fi
export SERVE_FAKE_SESSION=1
export SERVE_FAKE_LOG="${posix(serveLog)}"
export SERVE_FAKE_STORE="${posix(path.join(root, 'serve-store.json'))}"
exec "${posix(process.execPath)}" "${posix(SERVE_FAKE)}" "$@"
`);
  const env = { ...process.env, FAKE_SSH_SHELL: BASH, FAKE_SSH_PATH: posix(bin), FAKE_SSH_HOME: root, FAKE_SSH_CTRL: root, FAKE_SSH_LOG: path.join(root, 'ssh.log'), FAKE_SSH_SERVE_LOG: serveLog };
  const servePids = () => (fs.existsSync(serveLog) ? fs.readFileSync(serveLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);
  t.after(async () => {
    remote.shutdownRemoteHosts();
    // 用例失败时也不留进程：按假 serve 自己登记的 pid 精确结束。
    for (const info of servePids()) for (const pid of [info.pid, info.child]) { try { process.kill(pid); } catch { /* 已退出 */ } }
    await wait(300);
  });
  t.after(() => { setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 进程刚退出，目录稍后由系统清 */ } }, 500).unref(); });
  return { root, env, servePids, drop: () => fs.writeFileSync(path.join(root, 'drop-all'), ''), undrop: () => fs.rmSync(path.join(root, 'drop-all'), { force: true }) };
}

test('目标解析：user@host[:port]、别名；拒绝以 - 开头、带空白、端口越界', () => {
  assert.deepEqual(remote.parseTarget('me@10.1.2.3:2222'), { user: 'me', host: '10.1.2.3', port: 2222, label: 'me@10.1.2.3:2222' });
  assert.deepEqual(remote.parseTarget(' gz-dev '), { user: '', host: 'gz-dev', port: 0, label: 'gz-dev' });
  assert.equal(remote.parseTarget('-oProxyCommand=calc'), null);
  assert.equal(remote.parseTarget('me@host -p 1'), null);
  assert.equal(remote.parseTarget('me@host:70000'), null);
  assert.equal(remote.normalizeRemote({ target: 'me@h', dir: '' }).ok, false);
  assert.deepEqual(remote.normalizeRemote({ target: 'me@h', dir: '~/p' }).remote, { target: 'me@h', dir: '~/p', command: 'codeagent' });
});

test('参数拼装：转发口、远端口、token、端口参数；带空格与长路径的目录安全加引号', () => {
  const args = remote.serveArgs({ target: 'me@h:2222', command: 'codeagent', localPort: 51000, remotePort: 31000, token: 'ab'.repeat(32) });
  assert.ok(args.includes('-tt'));
  assert.equal(args[args.indexOf('-L') + 1], '127.0.0.1:51000:127.0.0.1:31000');
  assert.ok(args.includes('ExitOnForwardFailure=yes'));
  assert.ok(args.includes('StrictHostKeyChecking=accept-new') && args.includes('BatchMode=yes'));
  assert.ok(!args.some(a => /StrictHostKeyChecking=no/.test(a)));
  assert.equal(args[args.indexOf('-p') + 1], '2222');
  assert.equal(args.at(-2), 'me@h');
  assert.match(args.at(-1), /serve --host 127\.0\.0\.1 --port 31000 --token (ab){32}/);
  // 登录 shell：优先 bash -lc（读 .bash_profile / .bashrc 的 PATH），先报远端进程号再 exec serve。
  assert.match(args.at(-1), /^if command -v bash >\/dev\/null 2>&1; then exec bash -lc /);
  assert.match(args.at(-1), /__HUB_PID__.*exec codeagent serve/);
  // 远端补刀：先核对 /proc/<号>/cmdline 含本次端口与 token（进程号被复用时不误杀），再整组结束。
  const tk = 'ab'.repeat(32);
  assert.equal(remote.cleanupArgs({ target: 'me@h', pid: 4321, token: tk, port: 31000 }).at(-1),
    `if tr '\\000' ' ' < /proc/4321/cmdline 2>/dev/null | grep -qF -- '--port 31000 --token ${tk}'; then kill -TERM -- -4321 2>/dev/null || kill -TERM 4321 2>/dev/null; fi; true`);
  assert.throws(() => remote.cleanupArgs({ target: 'me@h', pid: '1; rm -rf ~', token: tk, port: 1 }), /进程号无效/);
  assert.throws(() => remote.cleanupArgs({ target: 'me@h', pid: 4321, token: "x'; rm -rf ~", port: 1 }), /口令无效/);
  assert.throws(() => remote.cleanupArgs({ target: 'me@h', pid: 4321, token: tk, port: '1;id' }), /端口无效/);
  // 远端命令：带单引号、$()、分号的整串当作一个命令名，不被 shell 拆开执行。
  const cmdArg = remote.serveArgs({ target: 'h', command: "/opt/my ca/codeagent'; touch x; $(id)", localPort: 1, remotePort: 2, token: tk }).at(-1);
  assert.ok(!/exec \/opt\/my ca/.test(cmdArg), cmdArg);
  const longDir = '/data/' + 'very-long-folder-name/'.repeat(12) + "it's mine";
  const pre = remote.precheckArgs({ target: 'h', dir: longDir, command: 'codeagent' }).at(-1);
  assert.ok(pre.includes("it'\\''\\'''\\''s mine") || pre.includes('very-long-folder-name'), pre);
  assert.equal(remote.remoteDirExpr('~/my proj'), `"$HOME"/'my proj'`);
  assert.equal(remote.remoteDirExpr('/srv/a b'), `'/srv/a b'`);
  assert.equal(remote.remoteDirExpr("/x/it's"), `'/x/it'\\''s'`);
});

test('预检错误分类：认证、指纹、解析、拒绝、超时、没装 CodeAgent、没找到 ssh', () => {
  const c = output => remote.classifySshFailure({ code: 255, output }).code;
  assert.equal(c('me@h: Permission denied (publickey,keyboard-interactive).'), 'auth');
  assert.equal(c('@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.'), 'hostkey');
  assert.equal(c('ssh: Could not resolve hostname x: No such host is known.'), 'dns');
  assert.equal(c('ssh: connect to host h port 22: Connection refused'), 'refused');
  assert.equal(c('ssh: connect to host h port 22: Connection timed out'), 'timeout');
  assert.equal(c('bash: codeagent: command not found'), 'no-codeagent');
  assert.equal(c('Error: Unknown command: serve'), 'old-version');
  assert.equal(remote.classifySshFailure({ spawnError: 'ENOENT' }).code, 'no-ssh');
  assert.match(remote.classifySshFailure({ code: 255, output: 'Permission denied' }).hint, /帮我配免密/);
  assert.match(remote.KEY_HINT_TERMINAL, /ssh-keygen/);
});

test('只给手动新建的普通 CodeAgent 会话：组队、会议、助理、功能会话不走远程', () => {
  const r = { target: 'me@h', dir: '/srv' };
  assert.equal(runMode.remoteAllowed('codeagent', { codeagentRemote: r }), true);
  assert.equal(runMode.usesServeRuntime('codeagent', { codeagentRemote: r }), true);
  for (const extra of [{ teamId: 't' }, { meetingId: 'm' }, { purpose: 'hub-assistant' }, { codeagentLiteFeature: true }, { resumePicker: true }]) {
    assert.equal(runMode.remoteAllowed('codeagent', { codeagentRemote: r, ...extra }), false, JSON.stringify(extra));
  }
  assert.equal(runMode.remoteAllowed('claude', { codeagentRemote: r }), false);
  assert.equal(runMode.usesServeRuntime('codeagent', {}), false); // 本地默认不变
});

test('最近服务器：去重、最新在前、最多 5 个', () => {
  let list = [];
  for (let i = 0; i < 7; i += 1) list = remote.rememberRecent(list, { target: `me@h${i}`, dir: '/srv' });
  list = remote.rememberRecent(list, { target: 'me@h3', dir: '/srv' });
  assert.equal(list.length, 5);
  assert.equal(list[0].target, 'me@h3');
  assert.equal(list.filter(item => item.target === 'me@h3').length, 1);
});

test('预检（替身远端）：成功解析 ~ 目录为绝对路径；认证失败、目录不存在、没装 CodeAgent 各给人话', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const { env } = fakeRemote(t);
  const ok = await remote.precheck({ target: 'me@good.test', dir: '~/proj dir' }, { sshPath: SSH_FAKE, env });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.match(ok.dir, /\/proj dir$/);
  assert.equal(ok.version, '1.2615.02.03');
  const denied = await remote.precheck({ target: 'me@denied.test', dir: '~' }, { sshPath: SSH_FAKE, env });
  assert.equal(denied.code, 'auth');
  const noDir = await remote.precheck({ target: 'me@good.test', dir: '~/nope' }, { sshPath: SSH_FAKE, env });
  assert.equal(noDir.code, 'no-dir');
  const noAgent = await remote.precheck({ target: 'me@good.test', dir: '~', command: 'not-installed-agent' }, { sshPath: SSH_FAKE, env });
  assert.equal(noAgent.code, 'no-codeagent');
  // 目录名带单引号、$()、分号：原样当目录，不被 shell 执行。
  const odd = "it's $(touch pwned-dir); x";
  fs.mkdirSync(path.join(env.FAKE_SSH_HOME, odd));
  const oddOk = await remote.precheck({ target: 'me@good.test', dir: '~/' + odd }, { sshPath: SSH_FAKE, env });
  assert.equal(oddOk.ok, true, JSON.stringify(oddOk));
  assert.ok(oddOk.dir.endsWith('/' + odd), oddOk.dir);
  const oddCmd = await remote.precheck({ target: 'me@good.test', dir: '~', command: "codeagent; touch pwned-cmd" }, { sshPath: SSH_FAKE, env });
  assert.equal(oddCmd.code, 'no-codeagent', JSON.stringify(oddCmd));
  for (const f of ['pwned-dir', 'pwned-cmd']) assert.ok(!fs.existsSync(path.join(env.FAKE_SSH_HOME, f)) && !fs.existsSync(path.join(env.FAKE_SSH_HOME, odd, f)), '没被执行：' + f);
  const noSsh = await remote.precheck({ target: 'me@good.test', dir: '~' }, { sshPath: path.join(os.tmpdir(), 'no-such-ssh-m4.exe'), env });
  assert.equal(noSsh.code, 'no-ssh');
});

test('拉起与转发 → 断线按退避自动重连 → 再断且重连用尽进终态 → 关闭后 ssh 与远端 serve 都退出', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: fx.root, sshPath: SSH_FAKE, env: fx.env, reconnectBaseMs: 300, reconnectMaxDelayMs: 600, reconnectMax: 3 });
  await host.ensure();
  assert.equal(host.remote, true);
  assert.equal(host.configDir, '');
  const firstPid = host.pid, firstPort = host.port;
  assert.equal((await serve.request(host.port, host.token, serve.HEALTH_PATH)).status, 200);
  assert.equal((await serve.request(host.port, 'wrong', serve.HEALTH_PATH)).status, 401);
  assert.deepEqual(remote.livePids(), [firstPid]);

  const events = [];
  const attempts = [];
  host.on('reconnecting', info => { events.push('reconnecting'); attempts.push(info); });
  host.on('reconnected', () => events.push('reconnected'));
  host.on('exit', error => events.push('exit:' + error.message));
  fx.drop();
  await until(() => events.includes('reconnecting'), '开始自动重连');
  fx.undrop();
  await until(() => events.includes('reconnected'), '自动重连成功', 30000);
  assert.notEqual(host.pid, firstPid);
  assert.equal((await serve.request(host.port, host.token, serve.HEALTH_PATH)).status, 200);
  assert.ok(!alive(firstPid));
  void firstPort;
  // 重连成功后当场补收上一代（不攒到关闭），且远端核对命令行对得上才结束。
  const readLog = () => fs.readFileSync(path.join(fx.root, 'ssh.log'), 'utf8');
  await until(() => /"remoteKill":\d+,"match":true/.test(readLog()), '重连成功后当场补收上一代', 15000);
  // 进程号被复用：拿当前这一代的号配一个对不上的 token 去补刀，远端核对不过、不结束。
  const cur = host.generations.find(g => g.token === host.token);
  assert.ok(cur && cur.pid > 1, JSON.stringify(host.generations));
  const wrong = remote.cleanupArgs({ target: 'me@good.test', pid: cur.pid, token: 'cd'.repeat(32), port: cur.port });
  require('node:child_process').spawnSync(process.execPath, [SSH_FAKE, ...wrong], { env: fx.env, windowsHide: true });
  assert.match(readLog(), new RegExp('"remoteKill":' + cur.pid + ',"match":false,"killed":0'));
  assert.equal((await serve.request(host.port, host.token, serve.HEALTH_PATH)).status, 200, '对不上的不误杀');

  assert.equal(attempts[0].attempt, 1);
  assert.equal(attempts[0].max, 3);
  attempts.length = 0;
  fx.drop(); // 再断且一直连不上：按 300→600→600 毫秒退避重拨 3 次，用尽进终态
  await until(() => events.some(e => e.startsWith('exit:')), '断线终态', 30000);
  assert.deepEqual(attempts.map(a => [a.attempt, a.delayMs]), [[1, 300], [2, 600], [3, 600]]);
  assert.match(events.find(e => e.startsWith('exit:')), /远程连接已断开：.*自动重连 3 次未接上/);
  assert.equal(host.running, false);
  await assert.rejects(host.ensure(), /远程连接已断开/);
  fx.undrop();

  const pids = fx.servePids();
  assert.ok(pids.length >= 2, '起过两代远端 serve');
  host.release();
  await until(() => host.stopped && !remote.listHosts().includes(host), '关闭');
  await until(() => pids.every(p => !alive(p.pid)), '远端 serve 全部退出：' + JSON.stringify(pids.map(p => [p.pid, alive(p.pid)])), 15000);
  const log = fs.readFileSync(path.join(fx.root, 'ssh.log'), 'utf8');
  assert.match(log, /"remoteKill":\d+/, '关闭时按远端进程号补刀');
  assert.ok(!/pkill/.test(log), '不按命令行匹配收进程');
});

test('重连退避：3→6→12→24→30→30 秒共 6 次；认证、指纹这类重拨无用的原因直接进终态', () => {
  const host = remote.createRemoteHost({ target: 'me@h', dir: '/srv', sshPath: SSH_FAKE });
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(n => host.reconnectDelay(n)), [3000, 6000, 12000, 24000, 30000, 30000]);
  assert.equal(host.reconnectMax, 6);
  host.refs = 1;
  const exits = [], tries = [];
  host.on('exit', e => exits.push(e.message));
  host.on('reconnecting', i => tries.push(i));
  host._lost({ code: 'auth', message: '认证失败' });
  assert.equal(tries.length, 0);
  assert.match(exits[0], /远程连接已断开：认证失败/);
  host.refs = 0;
  host.stopSync();
  assert.ok(!remote.listHosts().includes(host));
});

test('启动失败按原因报错，不留进程', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const host = remote.createRemoteHost({ target: 'me@denied.test', dir: '/srv', sshPath: SSH_FAKE, env: fx.env });
  await assert.rejects(host.ensure(), error => error.code === 'auth' && /没接受本机的钥匙/.test(error.message));
  assert.equal(host.pid, null);
  host.release();
});

test('会话层：远程目录原样给 serve，卡片收发一轮，「后台」终端连本地转发口；断线终态不回落本机终端', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-session-'));
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: '/srv/my proj', sshPath: SSH_FAKE, env: fx.env, reconnectMax: 0 }); // 本用例直接验终态：不走自动重连
  const terminals = [];
  const session = new CodeAgentServeSession({ id: 'hub-remote-1', kind: 'codeagent', cwd: '/srv/my proj', localCwd: storeDir, host, model: '', provider: '',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} },
    spawnTerminal: options => {
      const term = new (require('node:events').EventEmitter)();
      Object.assign(term, { options, onData: fn => { term.on('data', fn); return { dispose() {} }; }, onExit: fn => term.on('exit', fn), write() {}, resize() {}, kill: () => term.emit('exit', {}) });
      terminals.push(term);
      return term;
    } });
  const fallbacks = [], lost = [];
  session.on('serve-fallback', e => fallbacks.push(e));
  session.on('remote-lost', e => lost.push(e));
  session.on('action-error', () => {});
  t.after(() => { try { session.kill(); } catch { /* 已关 */ } setTimeout(() => { try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch { /* 稍后清 */ } }, 500).unref(); });
  await session.start();
  assert.equal(session.client.cwd, '/srv/my proj');
  assert.equal(session.client.query, '?directory=' + encodeURIComponent('/srv/my proj'));
  await session.send('你好远程');
  await until(() => session.runtime.state === 'completed', '收到回答', 20000);
  const items = [...session.items.values()];
  assert.ok(items.some(item => item.type === 'agentMessage' && /收到：你好远程/.test(item.text || '')), JSON.stringify(items).slice(0, 300));

  // 本机有这段对话的记录才会起终端（#3078；没有记录的情形见 unit-20261223-remote-backstage-notice）。
  fs.mkdirSync(path.join(storeDir, 'ca', 'projects', 'p'), { recursive: true }); fs.writeFileSync(path.join(storeDir, 'ca', 'projects', 'p', session.threadId + '.jsonl'), '{}\n');
  session.options.terminalConfigDir = path.join(storeDir, 'ca');
  await session.attachTerminal({ cols: 100, rows: 30 });
  const args = terminals[0].options.args;
  // 12-07 起「后台」终端经本机转发口连 serve（拦下 TUI 拆实例的请求），转发口指向的仍是这台远程主机的本地转发口。
  const tuiUrl = args[args.indexOf('--server-url') + 1];
  assert.match(tuiUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(session.tuiGuard.url, tuiUrl);
  assert.equal(session.tuiGuard.target, new URL(host.url).origin);
  assert.equal(args[args.indexOf('--server-dir') + 1], '/srv/my proj');
  assert.equal(terminals[0].options.cwd, storeDir);

  fx.drop();
  await until(() => lost.length > 0, '远程终态', 30000);
  assert.equal(fallbacks.length, 0, '远程会话不回落本机终端');
  assert.equal(session.runtime.connection, 'disconnected');
  assert.match(session.runtime.reason || '', /核对连接/);
  fx.undrop();
});

test('会话层：断线期间卡片显示「正在重连（第 N 次）」，接上后收起提示、原对话可继续收发', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-session-'));
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: '/srv/p', sshPath: SSH_FAKE, env: fx.env, reconnectBaseMs: 1500, reconnectMaxDelayMs: 3000, reconnectMax: 4 });
  const session = new CodeAgentServeSession({ id: 'hub-remote-2', kind: 'codeagent', cwd: '/srv/p', localCwd: storeDir, host, model: '', provider: '',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('不该开终端'); } });
  const shown = [], cleared = [], lost = [], fallbacks = [];
  session.on('action-error', m => shown.push(m));
  session.on('action-error-cleared', m => cleared.push(m));
  session.on('remote-lost', e => lost.push(e));
  session.on('serve-fallback', e => fallbacks.push(e));
  t.after(() => { try { session.kill(); } catch { /* 已关 */ } setTimeout(() => { try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch { /* 稍后清 */ } }, 500).unref(); });
  await session.start();
  await session.send('第一句');
  await until(() => session.runtime.state === 'completed', '第一轮回答', 20000);

  fx.drop();
  await until(() => shown.some(m => /正在重连（第 1\/4 次/.test(m)), '显示正在重连', 15000);
  fx.undrop();
  await until(() => cleared.some(m => /正在重连/.test(m)), '接上后收起重连提示', 30000);
  await until(() => session.runtime.connection === 'connected' && session.client && !session.client.closed, '会话重新接上', 30000);
  assert.equal(lost.length, 0, '没进断开终态');
  assert.equal(fallbacks.length, 0, '没回落本机终端');
  await session.send('第二句');
  await until(() => [...session.items.values()].some(item => item.type === 'agentMessage' && /收到：第二句/.test(item.text || '')), '重连后第二轮回答', 20000);
});

test('退出竞态：关主窗口时本机 SSH 仍在退出，远端善后不能漏发或重复发送', async t => {
  let finishLocal;
  const closing = new Promise(resolve => { finishLocal = resolve; });
  const tree = t.mock.method(serve, 'killTree', () => closing);
  const calls = [];
  const host = remote.createRemoteHost({
    target: 'me@host.invalid', dir: '/srv', sshPath: 'ssh',
    spawnImpl(command, args, opts) {
      const child = new (require('node:events').EventEmitter)();
      child.unref = () => {};
      calls.push({ command, args, opts });
      queueMicrotask(() => child.emit('close', 0));
      return child;
    },
  });
  const stop = t.mock.method(host, 'stop');
  const gen = { pid: 43210, port: 38671, token: 'a1'.repeat(32) };
  host.generations.push(gen);
  host.proc = { pid: 0 };
  host.release(); // 退出前逐个收会话，此时本地关闭还没有完成。
  const pending = stop.mock.calls[0].result;
  try {
    assert.ok(remote.listHosts().includes(host));
    assert.equal(tree.mock.callCount(), 1);
    host.stopSync(); // will-quit
    host.stopSync();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].args, remote.cleanupArgs({ target: host.target, ...gen }));
    assert.equal(calls[0].opts.windowsHide, true);
    assert.equal(calls[0].opts.stdio, 'ignore');
    assert.equal(host.generations.length, 0);
  } finally { finishLocal(); await pending; }
  assert.equal(calls.length, 1);
  assert.equal(tree.mock.callCount(), 1);
  assert.ok(!remote.listHosts().includes(host));
});

test('退出竞态：仅密码登录或无待收记录时，不额外拨 SSH', () => {
  for (const passwordOnly of [true, false]) {
    let launches = 0;
    const host = remote.createRemoteHost({ target: 'me@host.invalid', dir: '/srv', sshPath: 'ssh',
      spawnImpl: () => { launches++; return { unref() {} }; } });
    host._password = () => passwordOnly ? 'test-only' : '';
    host.stopped = true;
    if (passwordOnly) host.generations.push({ pid: 43210, port: 38671, token: 'b2'.repeat(32) });
    host.stopSync();
    assert.equal(launches, 0);
    assert.ok(!remote.listHosts().includes(host));
  }
});

test('退出竞态：主窗口已关，等正在退出的 SSH 完成，有界等待超时也不重复停止', async t => {
  assert.equal(await remote.waitForRemoteStops(3000), true);
  let finishLocal;
  const closing = new Promise(resolve => { finishLocal = resolve; });
  const tree = t.mock.method(serve, 'killTree', () => closing);
  const host = remote.createRemoteHost({ target: 'me@host.invalid', dir: '/srv', sshPath: 'ssh',
    spawnImpl: () => { throw new Error('本例无远端进程'); } });
  host.proc = { pid: 0 };
  host.release();
  try {
    assert.equal(await remote.waitForRemoteStops(20), false);
    assert.equal(tree.mock.callCount(), 1);
    const pending = remote.waitForRemoteStops(3000);
    finishLocal();
    assert.equal(await pending, true);
    assert.equal(await remote.waitForRemoteStops(20), true);
    assert.equal(tree.mock.callCount(), 1);
    assert.ok(!remote.listHosts().includes(host));
  } finally { finishLocal(); await host.stop(); }
});

test('误杀防护：进程号读到换行才算完整；Hub 退出只结束自己的 ssh 进程树，不按端口找占用者', () => {
  assert.equal(remote.parseHubPid('__HUB_PID__432'), 0, '分块截断时不认');
  assert.equal(remote.parseHubPid('__HUB_PID__43210\r\nserve…'), 43210);
  assert.equal(remote.parseHubPid('__HUB_PID__1\n'), 0);
  const calls = [];
  remote.killSshTreeSync(4321, { platform: 'win32', exec: (cmd, args) => calls.push([cmd, ...args]) });
  assert.equal(calls.length, 1, '只杀 ssh 进程树，不查 netstat 端口占用');
  assert.match(calls[0][0], /System32[\\/]taskkill\.exe$/i, 'taskkill 用 System32 全路径');
  assert.deepEqual(calls[0].slice(1), ['/T', '/F', '/PID', '4321']);
  // stopSync 路径不再调用按端口结束的 killServeSync
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'codeagent-remote-host.js'), 'utf8');
  assert.ok(!/killServeSync/.test(src));
});

test('不静默落本机：选了远程却缺失或无效就报错；重建与恢复都带上远程目标', () => {
  const runMode = require('../core/codeagent-run-mode');
  const good = { target: 'me@h', dir: '/srv/p' };
  assert.deepEqual(runMode.resolveRemote('codeagent', { codeagentRemote: good, codeagentRemoteRequired: true }).remote, { target: 'me@h', dir: '/srv/p', command: 'codeagent' });
  assert.equal(runMode.resolveRemote('codeagent', { codeagentRemote: { invalid: true }, codeagentRemoteRequired: true }).error, runMode.REMOTE_INVALID_MESSAGE);
  assert.equal(runMode.resolveRemote('codeagent', { codeagentRemoteRequired: true }).error, runMode.REMOTE_INVALID_MESSAGE);
  assert.equal(runMode.resolveRemote('codeagent', { codeagentRemote: { target: 'me@h', dir: '/x"y' }, codeagentRemoteRequired: true }).error, runMode.REMOTE_INVALID_MESSAGE);
  assert.equal(runMode.resolveRemote('codeagent', {}).remote, null);
  assert.equal(runMode.resolveRemote('codeagent', { codeagentRemote: good, teamId: 't1' }).remote, null, '组队不走远程（入口本来就没有）');
  // 首连失败 → 「核对连接」：会话没有原生 ID，走关旧建新；带上远程目标并标成必须远程。
  const old = { id: 's1', kind: 'codeagent', cwd: 'C:/x', codeagentRemote: good, acpCapabilities: {} };
  assert.deepEqual(runMode.remoteRelaunchOpts(old), { codeagentRemote: good, codeagentRemoteRequired: true, codeagentRunMode: 'serve' });
  assert.deepEqual(runMode.remoteRelaunchOpts({ kind: 'codeagent' }), {});
  const relaunched = runMode.resolveRemote('codeagent', { cwd: old.cwd, ...runMode.remoteRelaunchOpts(old) });
  assert.deepEqual(relaunched.remote, { ...good, command: 'codeagent' }, '仍是远程');
  // 已有原生会话的重启 / 恢复：恢复参数里带远程目标。
  const meta = require('../core/session-capabilities').buildSessionResumeMeta({ ...old, acpSid: 'ses_1', runtimeBackend: 'acp' });
  assert.deepEqual(meta.codeagentRemote, good);
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  assert.match(handlers, /remoteRelaunchOpts\(old\)/, '关旧建新路径带远程');
  assert.match(handlers, /&& !old\.codeagentRemote/, '远程会话不改建本机终端');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'resume-session-handlers.js'), 'utf8'), /remoteRelaunchOpts\(meta\)/);
  // 远端目录有双引号：「后台」终端没法安全传，直接拦下说明。
  assert.match(remote.normalizeRemote({ target: 'me@h', dir: '/a"b' }).error, /双引号/);
});

test('只认健康接口 2xx：远端口撞上别人的服务（回 401）不算连通，换口重拨', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const http = require('node:http');
  const busy = http.createServer((req, res) => { res.writeHead(401); res.end('nope'); });
  await new Promise(resolve => busy.listen(0, '127.0.0.1', resolve));
  t.after(() => busy.close());
  const busyPort = busy.address().port;
  const freePort = await serve.freePort();
  const ports = [busyPort, freePort];
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: fx.root, sshPath: SSH_FAKE, env: fx.env, remotePortFn: () => ports.shift() || freePort });
  await host.ensure();
  assert.equal(host.remotePort, freePort, '换到了新端口');
  assert.equal((await serve.request(host.port, host.token, serve.HEALTH_PATH)).status, 200);
  host.release();
});

test('会话层：生成中断线 → 自动重连后接回原对话、不卡在结果不明；5 分钟内再断仍自动重连', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-session-'));
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: '/srv/p', sshPath: SSH_FAKE, env: fx.env, reconnectBaseMs: 800, reconnectMaxDelayMs: 1500, reconnectMax: 5 });
  const session = new CodeAgentServeSession({ id: 'hub-remote-3', kind: 'codeagent', cwd: '/srv/p', localCwd: storeDir, host, model: '', provider: '',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('不该开终端'); } });
  const lost = [], fallbacks = [];
  session.on('remote-lost', e => lost.push(e));
  session.on('serve-fallback', e => fallbacks.push(e));
  session.on('action-error', () => {});
  t.after(() => { try { session.kill(); } catch { /* 已关 */ } setTimeout(() => { try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch { /* 稍后清 */ } }, 500).unref(); });
  await session.start();
  const reply = text => [...session.items.values()].some(item => item.type === 'agentMessage' && new RegExp('收到：' + text).test(item.text || ''));
  // 生成中：「沉默」剧本发一个 running 的工具调用后不再出事件，这一轮一直挂着。
  void session.send('沉默一下').catch(() => {});
  await until(() => !!session.active, '这一轮在跑', 15000);
  fx.drop();
  await until(() => !!host.starting, '开始重连', 15000);
  fx.undrop();
  await until(() => !session.active && session.runtime.connection === 'connected' && session.client && !session.client.closed, '生成中断线后重新接上、这一轮收起', 40000);
  assert.equal(lost.length, 0, '没进断开终态');
  assert.equal(fallbacks.length, 0);
  await session.send('第二句');
  await until(() => reply('第二句'), '接回后能接着问', 20000);
  // 5 分钟内第二次、第三次断：仍自动重连（以前一次断线记两次，第二次就误进终态）。
  for (const round of ['第三句', '第四句']) {
    fx.drop();
    await until(() => !!host.starting, '再次重连 ' + round, 15000);
    fx.undrop();
    await until(() => session.runtime.connection === 'connected' && session.client && !session.client.closed && !host.starting && !session.recovering, '再次接上 ' + round, 40000);
    await session.send(round);
    await until(() => reply(round), '再断后接着问 ' + round, 20000);
  }
  assert.equal(lost.length, 0, '多次断线都没误进终态');
});

test('核对连接与断开后发送：重建会话而不复用旧连接；断开后发消息明说没发出、不改道终端；关闭时取消退避', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const handlers = fs.readFileSync(path.join(__dirname, '..', 'main', 'ipc', 'session-handlers.js'), 'utf8');
  // 远程会话（codeagentRemote）必须走冷重启；同一行另认「启动配置待生效」的 ACP 会话（群聊成员详细配置保存过改动），不影响远程这一半。
  assert.match(handlers, /const relaunchAcp = \(options\.relaunch === true \|\| !!old\.codeagentRemote(?: \|\| old\.launchConfigPending === true)?(?: \|\| !!pendingModel)?\) && old\.runtimeBackend === 'acp';/);
  assert.match(handlers, /const native = options\.cardSwitch \|\| channelCold \|\| relaunchAcp \? null/);
  const fx = fakeRemote(t);
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-session-'));
  const host = remote.createRemoteHost({ target: 'me@good.test', dir: '/srv/p', sshPath: SSH_FAKE, env: fx.env, reconnectMax: 0 });
  const session = new CodeAgentServeSession({ id: 'hub-remote-4', kind: 'codeagent', cwd: '/srv/p', localCwd: storeDir, host, model: '', provider: '',
    recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('不该开终端'); } });
  const lost = [];
  session.on('remote-lost', e => lost.push(e));
  session.on('action-error', () => {});
  t.after(() => { try { session.kill(); } catch { /* 已关 */ } setTimeout(() => { try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch { /* 稍后清 */ } }, 500).unref(); });
  await session.start();
  fx.drop();
  await until(() => lost.length > 0, '断开终态', 30000);
  fx.undrop();
  await assert.rejects(session.send('断开后发'), error => error.notSent === true && error.remoteLost === true && /没有发出.*核对连接/.test(error.message) && !/终端/.test(error.message));

  // 退避等待中关闭：立刻取消，不再拨号、不再报终态。
  const fx2 = fakeRemote(t);
  const h2 = remote.createRemoteHost({ target: 'me@good.test', dir: fx2.root, sshPath: SSH_FAKE, env: fx2.env, reconnectBaseMs: 20000, reconnectMaxDelayMs: 20000, reconnectMax: 3 });
  await h2.ensure();
  const exits = [];
  h2.on('exit', e => exits.push(e.message));
  fx2.drop();
  await until(() => !!h2.backoffTimer, '进入退避等待', 15000);
  fx2.undrop();
  const spawnsBefore = fs.readFileSync(path.join(fx2.root, 'ssh.log'), 'utf8').split('\n').filter(l => /"args"/.test(l) && /-tt/.test(l)).length;
  const t0 = Date.now();
  h2.release();
  await until(() => h2.stopped && !h2.starting, '关闭后退避取消', 5000);
  assert.ok(Date.now() - t0 < 5000, '没等满 20 秒');
  await new Promise(resolve => setTimeout(resolve, 500));
  const spawnsAfter = fs.readFileSync(path.join(fx2.root, 'ssh.log'), 'utf8').split('\n').filter(l => /"args"/.test(l) && /-tt/.test(l)).length;
  assert.equal(spawnsAfter, spawnsBefore, '关闭后没再拨号');
  assert.deepEqual(exits, [], '关闭后不报终态');
});

test('远端转义：cd 加 --、命令不许 - 开头、~/ 带空格也展开到家目录', () => {
  const pre = remote.precheckArgs({ target: 'h', dir: '-P', command: '~/my ca/codeagent' }).at(-1);
  assert.ok(pre.includes("cd -- '\\''-P'\\''"), pre);
  assert.ok(pre.includes('"$HOME"/'), pre);
  assert.ok(pre.includes('&& rc=0 || rc=$?'), 'set -e 下也取得到退出码');
  assert.match(remote.normalizeRemote({ target: 'me@h', dir: '/x', command: '-oProxyCommand=x' }).error, /不能以 - 开头/);
});

test('首连失败 → 核对连接 → 仍是远程（替身远端：首连断网进终态，按重建参数起新会话仍连同一台服务器同一目录）', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const runMode = require('../core/codeagent-run-mode');
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-remote-session-'));
  t.after(() => setTimeout(() => { try { fs.rmSync(storeDir, { recursive: true, force: true }); } catch { /* 稍后清 */ } }, 500).unref());
  const info = { id: 'hub-remote-5', kind: 'codeagent', cwd: storeDir, codeagentRemote: { target: 'me@good.test', dir: '/srv/p', command: 'codeagent' }, acpCapabilities: {} };
  const make = (remoteOpts, id) => {
    const host = remote.createRemoteHost({ ...remoteOpts, sshPath: SSH_FAKE, env: fx.env, reconnectMax: 0 });
    const session = new CodeAgentServeSession({ id, kind: 'codeagent', cwd: remoteOpts.dir, localCwd: storeDir, host, model: '', provider: '',
      recoverDelayMs: 10, permissionMode: 'default', profileId: 'codeagent-serve', storeDir, launch: { env: {} }, spawnTerminal: () => { throw new Error('不该开终端'); } });
    session.on('action-error', () => {});
    t.after(() => { try { session.kill(); } catch { /* 已关 */ } });
    return session;
  };
  // 首连就断网：会话进终态（remote-lost），不回落本机终端。
  fx.drop();
  const first = make(info.codeagentRemote, info.id);
  const lost = [], fallbacks = [];
  first.on('remote-lost', e => lost.push(e));
  first.on('serve-fallback', e => fallbacks.push(e));
  await assert.rejects(first.start());
  assert.equal(lost.length, 1);
  assert.equal(fallbacks.length, 0, '首连失败不改道本机终端');
  first.kill();
  fx.undrop();
  // 「核对连接」：会话没有原生 ID（能力为空）→ 关旧建新，重建参数带远程目标并标成必须远程。
  const relaunch = { cwd: info.cwd, ...runMode.remoteRelaunchOpts(info) };
  const resolved = runMode.resolveRemote('codeagent', relaunch);
  assert.ok(resolved.remote && !resolved.error, JSON.stringify(resolved));
  const second = make(resolved.remote, info.id + '-2');
  await second.start();
  assert.equal(second.host.remote, true, '仍是远程主机');
  assert.equal(second.host.target, 'me@good.test');
  assert.equal(second.client.cwd, '/srv/p', '仍是服务器上的目录');
  await second.send('核对后再问');
  await until(() => [...second.items.values()].some(item => item.type === 'agentMessage' && /收到：核对后再问/.test(item.text || '')), '重建后能答', 20000);
});

test('远程会话不走本机模型校验：不跑本机 CodeAgent 参数探测与模型钉选，清掉本机模型/菜单/供应商（源码守卫）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'core', 'session-manager.js'), 'utf8');
  assert.match(src, /if \(remoteCodeAgent\) codeagentLaunch = \{ sessionId: opts\.resumeCCSessionId \|\| opts\.acpSid \|\| null, fixedModel: '', model: '', settingsModel: '', requiresMenu: false, remote: true \};\s*else try \{ codeagentLaunch = buildCodeAgentPtyLaunch\(/,
    '远程会话跳过 buildCodeAgentPtyLaunch（本机 --help、resolveCodeAgentPin）');
  assert.match(src, /codeagentRemote: remoteCodeAgent, codeagentRunMode: 'serve', model: undefined, fixedModel: undefined,\s*codeagentModelPick: false, codeagentModelProvider: undefined/, '远程会话清掉本机模型、菜单、供应商');
  assert.match(src, /codeagentLaunch\.remote \? \{\} : require\('\.\/session-model-pin'\)\.modelPinFields\(codeagentLaunch\)/, '远程不写本机模型钉选字段');
  assert.match(src, /isCodeAgentEarly && !opts\.codeagentRemote && codeAgentRouteModel\(opts\) && freshLaunch/, '远程不核本机账号模型');
  assert.match(src, /isCodeAgentEarly && !opts\.codeagentRemote && \(opts\.codeagentAccount === 'pool'/, '远程不挑本机号池');
  assert.match(src, /if \(bound\.cwd && !info\.codeagentRemote\) info\.cwd = bound\.cwd;/, '远端目录不写进本机 cwd');
  assert.match(src, /if \(info\.codeagentPickFallback\) return;\s*\/\/[^\n]*\n\s*if \(info\.codeagentRemote\) return;/, '恢复与发送前不按本机模型清单核对远程会话（不抛模型不可用、不改会话 ID）');
  // 面板不再用原生 datalist（Electron 自动填充驱动空指针崩溃）。
  const panel = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'codeagent-remote-panel.js'), 'utf8');
  assert.ok(!/<datalist|\slist="/.test(panel), '远程面板没有 datalist / list 属性');
  // 第 1 期：「勿在多人共用服务器使用」收进「运行在」旁的 ⓘ 悬停（琥珀色风险图标），不占一行。
  assert.match(panel, /多人共用的服务器/, '「勿在多人共用服务器使用」仍在');
  assert.match(panel, /setIconHint\(el\('info'\), INFO_TEXT, \{ tone: 'risk' \}\)/, '提示放在 ⓘ 悬停里');
});
