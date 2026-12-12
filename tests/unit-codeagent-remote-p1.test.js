'use strict';
// 远程 CodeAgent 第 1 期：读 ~/.ssh/config、跳板机参数、伪终端答密码、逐项检查、「帮我配免密」、只能密码登录的服务器。
// 远端用替身：假 ssh（tests/fixtures/ssh-fake）——pw.* 要密码（secret）、放了钥匙后认钥匙；pwonly.* 只认密码；otp.* 要验证码。
// 伪终端用 Hub 自带的 node-pty；没有 Git Bash 的机器跳过需要「远端」的用例。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const remote = require('../core/codeagent-remote-host');
const authPty = require('../core/ssh-auth-pty');
const { listSshConfigHosts } = require('../core/ssh-config-hosts');

const SSH_FAKE = path.join(__dirname, 'fixtures', 'ssh-fake', 'ssh-fake.js');
const SERVE_FAKE = path.join(__dirname, 'fixtures', 'codeagent-serve-fake', 'codeagent-serve-fake.js');
const BASH = process.env.FAKE_SSH_SHELL || (process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash');
const hasBash = fs.existsSync(BASH);
const KEYGEN = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh-keygen.exe') : '/usr/bin/ssh-keygen';
const posix = p => p.split(path.sep).join('/');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 稍后由系统清 */ } }, 500).unref(); });
  return dir;
}

// 「远端」：HOME=root（authorized_keys 真写在 root/.ssh 下），PATH 里有假 codeagent；「本机」钥匙目录另放（AI_HUB_SSH_HOME）。
function fakeRemote(t) {
  const root = tmp(t, 'hub-remote-p1-');
  const local = tmp(t, 'hub-remote-p1-local-');
  const bin = path.join(root, 'fakebin'); // 不放 ~/bin：那是自动查找的常见目录之一
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, 'proj'));
  const serveLog = path.join(root, 'serve.log');
  fs.writeFileSync(path.join(bin, 'codeagent'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "CodeAgent 1.2615.02.03"; exit 0; fi
if [ "$1" = "serve" ] && [ "$2" = "--help" ]; then echo "Usage: codeagent serve"; exit 0; fi
export SERVE_FAKE_SESSION=1
export SERVE_FAKE_LOG="${posix(serveLog)}"
export SERVE_FAKE_STORE="${posix(path.join(root, 'serve-store.json'))}"
exec "${posix(process.execPath)}" "${posix(SERVE_FAKE)}" "$@"
`);
  const env = { ...process.env, FAKE_SSH_SHELL: BASH, FAKE_SSH_PATH: posix(bin), FAKE_SSH_HOME: root, FAKE_SSH_CTRL: root, FAKE_SSH_LOG: path.join(root, 'ssh.log'),
    FAKE_SSH_SERVE_LOG: serveLog, AI_HUB_SSH_HOME: local, ...(fs.existsSync(KEYGEN) ? { AI_HUB_SSH_KEYGEN_PATH: KEYGEN } : {}) };
  if (!fs.existsSync(KEYGEN)) {
    fs.mkdirSync(path.join(local, '.ssh'));
    fs.writeFileSync(path.join(local, '.ssh', 'id_ed25519'), 'fake');
    fs.writeFileSync(path.join(local, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeKeyForTests0000000000000000000000000 test@pc\n');
  }
  t.after(async () => {
    remote.shutdownRemoteHosts();
    authPty.passwordVault.clear();
    const pids = fs.existsSync(serveLog) ? fs.readFileSync(serveLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    for (const info of pids) for (const pid of [info.pid, info.child]) { try { process.kill(pid); } catch { /* 已退出 */ } }
    await wait(300);
  });
  const authorized = () => { try { return fs.readFileSync(path.join(root, '.ssh', 'authorized_keys'), 'utf8'); } catch { return ''; } };
  return { root, local, env, authorized };
}

test('读 ~/.ssh/config：具体别名、跳过通配、Include、Match 段不串、BOM、ProxyJump none', t => {
  const home = tmp(t, 'hub-sshcfg-');
  const dir = path.join(home, '.ssh');
  fs.mkdirSync(path.join(dir, 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config'), '\uFEFFHost gz-dev gz-dev2\n  HostName 10.1.2.3\n  User me\n  Port 2222\n  ProxyJump jump@bastion\n'
    + 'Host *.corp !x\n  User nobody\nMatch host foo\n  User wrong\nHost plain\n  HostName=plain.example\n  ProxyJump none\nInclude conf.d/*.conf\n');
  fs.writeFileSync(path.join(dir, 'conf.d', 'a.conf'), 'Host inc-host\n  HostName inc.example\n');
  const hosts = listSshConfigHosts({ env: { AI_HUB_SSH_HOME: home } });
  assert.deepEqual(hosts.map(h => h.alias), ['gz-dev', 'gz-dev2', 'plain', 'inc-host']);
  assert.deepEqual(hosts[0], { alias: 'gz-dev', hostName: '10.1.2.3', user: 'me', port: 2222, proxyJump: 'jump@bastion' });
  assert.equal(hosts[2].hostName, 'plain.example');
  assert.equal(hosts[2].user, '', 'Match 段里的 User 不串到后面的主机');
  assert.equal(hosts[2].proxyJump, '');
  assert.deepEqual(listSshConfigHosts({ env: { AI_HUB_SSH_HOME: path.join(home, 'none') } }), []);
});

function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.written = [];
  proc.write = text => proc.written.push(text);
  proc.say = text => proc.stdout.emit('data', Buffer.from(text));
  return proc;
}

test('伪终端答提示：指纹答 yes、密码答一次、再问＝密码不对、验证码停、没密码停', () => {
  let proc = fakeProc(), outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say('The authenticity of host ... Are you sure you want to continue connecting (yes/no/[fingerprint])? ');
  proc.say("\x1b[1;1Hme@h's password: ");
  assert.deepEqual(proc.written, ['yes\r', 'pw1\r']);
  proc.say('\r\nPermission denied, please try again.\r\n');
  proc.say("me@h's password: ");
  assert.equal(outcome, 'bad-password');
  assert.equal(proc.written.length, 2, '密码不对时不拿同一个密码反复试');

  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say('Verification code: ');
  assert.equal(outcome, 'otp');
  assert.deepEqual(proc.written, []);

  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { onOutcome: r => { outcome = r.code; } });
  proc.say('Password: ');
  assert.equal(outcome, 'no-password');

  // ~/.ssh/config 里 ProxyJump 的跳板机 + 目标机各问一次：同一个密码答两次是正常的。
  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say("jump@b's password: "); proc.say("\r\nme@h's password: ");
  assert.equal(outcome, null);
  assert.deepEqual(proc.written, ['pw1\r', 'pw1\r']);

  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say("me@h's password: "); proc.say('\r\nPermission denied, please'); proc.say(' try again.\r\n'); proc.say("me@h's password: ");
  assert.equal(outcome, 'bad-password');
  assert.deepEqual(proc.written, ['pw1\r']);
  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say("Enter passphrase for key '/home/me/.ssh/id_ed25519': ");
  assert.equal(outcome, 'key-passphrase');
  assert.deepEqual(proc.written, []);

  // 登录成功（看到远端记号）之后不再应答：远端程序打「password:」也不会把密码写进去。
  proc = fakeProc(); outcome = null;
  authPty.attachAnswerer(proc, { password: 'pw1', onOutcome: r => { outcome = r.code; } });
  proc.say("me@h's password: "); proc.say('\r\n__HUB_PID__4321\r\n'); proc.say('db password: ');
  assert.deepEqual(proc.written, ['pw1\r']);
  assert.equal(outcome, null);

  authPty.passwordVault.set('me@h', 'x');
  assert.equal(authPty.passwordVault.get('me@h'), 'x');
  assert.equal(authPty.passwordVault.get('me@other'), '');
  authPty.passwordVault.clear();
});

test('伪终端模式只用密码类认证（不碰本机钥匙）；跳板机不单设（走 ~/.ssh/config 的 ProxyJump）', () => {
  const batch = remote.baseArgs('me@h', { batch: true });
  assert.ok(batch.includes('BatchMode=yes'));
  const interactive = remote.baseArgs('me@h', { batch: false });
  assert.ok(interactive.includes('NumberOfPasswordPrompts=1') && interactive.includes('PubkeyAuthentication=no') && !interactive.includes('BatchMode=yes'));
  assert.ok(!interactive.includes('-J') && !batch.some(a => /ProxyCommand/.test(a)));
  assert.deepEqual(remote.normalizeRemote({ target: 'me@h', dir: '~', jump: 'j@b', auth: 'password' }).remote, { target: 'me@h', dir: '~', command: 'codeagent', auth: 'password' });
});

test('审查回归：起不了 ssh 不崩、登录后远端的 Permission denied 不算密码错、报错不带密码、公钥注释清洗、带口令私钥识别', async t => {
  // 伪终端起不了（路径不存在）：转成人话，不抛 ReferenceError。
  const res = await remote.runSsh('C:\\no-such-dir\\no-such-ssh.exe', ['-V'], { password: 'pw', timeoutMs: 5000 });
  assert.equal(remote.classifySshFailure(res).code, 'no-ssh', JSON.stringify(res));
  assert.equal(remote.passwordRejected({ answered: 1, code: 255, output: 'me@h: Permission denied (password).' }), true);
  assert.equal(remote.passwordRejected({ answered: 1, code: 126, output: '__HUB_SSH_OK__\r\nbash: codeagent: Permission denied' }), false);
  assert.equal(remote.passwordRejected({ answered: 0, code: 255, output: 'Permission denied' }), false);
  // 回显里夹着终端控制码的密码也抹掉。
  const msg = remote.classifySshFailure({ code: 1, secret: 'S3cr3t!', output: 'me@h password: S3c\x1b[1;27Hr3t!\r\nsomething broke' });
  assert.doesNotMatch(msg.message, /S3cr3t/);
  const script = remote.authorizeScript("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFake \\'; touch /tmp/pwn; #");
  assert.doesNotMatch(script, /pwn;|\\\\/);
  assert.match(script, /AAAAC3NzaC1lZDI1NTE5AAAAIFake/);
  const keyDir = tmp(t, 'hub-key-enc-');
  fs.mkdirSync(path.join(keyDir, '.ssh'));
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), Buffer.from([0, 0, 0, 10]), Buffer.from('aes256-ctr'), Buffer.from([0, 0, 0, 6]), Buffer.from('bcrypt')]).toString('base64');
  const kind = 'OPENSSH PRIV' + 'ATE KEY'; // 分段拼：整串字面量会被发版泄露检查当成真私钥
  fs.writeFileSync(path.join(keyDir, '.ssh', 'id_ed25519'), `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----\n`);
  fs.writeFileSync(path.join(keyDir, '.ssh', 'id_ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEnc me@pc\n');
  assert.equal(remote.findLocalKey({ env: { AI_HUB_SSH_HOME: keyDir } }).encrypted, true);
  const setup = await remote.setupKey({ target: 'me@h', password: 'x' }, { sshPath: SSH_FAKE, env: { ...process.env, AI_HUB_SSH_HOME: keyDir } });
  assert.equal(setup.code, 'key-passphrase');
  assert.equal(remote.osLabel('Linux x86_64', 'Ubuntu 24.04 LTS'), 'Linux x86_64 · Ubuntu 24.04 LTS');
});

test('报错分类：端口不是 SSH、登录后远端马上退出（#957）、认证失败给「帮我配免密」', () => {
  assert.equal(remote.classifySshFailure({ code: 255, output: 'kex_exchange_identification: banner line contains invalid characters' }).code, 'not-ssh');
  assert.equal(remote.classifySshFailure({ code: 255, output: 'kex_exchange_identification: Connection closed by remote host' }).code, 'not-ssh');
  const exited = remote.classifySshFailure({ code: 1, output: '__HUB_PID__123\r\nError: not logged in\r\nConnection to 10.0.0.1 closed.\r\n' });
  assert.equal(exited.code, 'remote-exited');
  assert.match(exited.message, /已登录服务器.*马上退出.*not logged in/);
  const auth = remote.classifySshFailure({ code: 255, output: 'me@h: Permission denied (publickey).' });
  assert.equal(auth.code, 'auth');
  assert.match(auth.hint, /帮我配免密/);
});

test('逐项结果：第一项失败后其余标 skip；公钥格式不对拒绝追加', () => {
  const steps = remote.buildSteps({ login: { state: 'ok' }, dir: { state: 'fail', detail: 'x', action: 'edit-dir' } });
  assert.deepEqual(steps.map(s => [s.id, s.state]), [['login', 'ok'], ['dir', 'fail'], ['installed', 'skip'], ['logged-in', 'skip'], ['serve', 'skip']]);
  assert.equal(steps[1].action, 'edit-dir');
  assert.throws(() => remote.authorizeScript("ssh-ed25519 AAAA'; rm -rf ~"), /公钥格式不对/);
  const script = remote.authorizeScript('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 me@pc');
  assert.match(script, /grep -qF/);
  assert.match(script, /__HUB_KEY_OK__/);
});

test('逐项检查（替身远端）：钥匙登录 → 五项全过；没登录 CodeAgent 只提醒不挡', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  let res = await remote.precheck({ target: 'me@ok.example', dir: '~/proj' }, { sshPath: SSH_FAKE, env: fx.env });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.auth, 'key');
  assert.deepEqual(res.steps.map(s => [s.id, s.state]), [['login', 'ok'], ['dir', 'ok'], ['installed', 'ok'], ['logged-in', 'warn'], ['serve', 'ok']]);
  assert.equal(res.steps[3].copyText, 'codeagent auth login');
  assert.match(res.steps[2].detail, /1\.2615/);
  assert.match(res.steps[0].detail, /x86_64|aarch64|arm64/, '能登录这一行带系统与架构');
  assert.equal(res.os, res.steps[0].detail);
  // 不在 PATH 里、装在常见目录且叫 codeagentcli：自动找到，记成完整路径，开会话就用它。
  const local = path.join(fx.root, '.local', 'bin');
  fs.mkdirSync(local, { recursive: true });
  fs.copyFileSync(path.join(fx.root, 'fakebin', 'codeagent'), path.join(local, 'codeagentcli'));
  // 「远端」PATH 只留系统基本目录（不继承本机 PATH，本机可能真装了 CodeAgent）。
  const noPath = Object.fromEntries(Object.entries(fx.env).filter(([k]) => k.toLowerCase() !== 'path'));
  Object.assign(noPath, { FAKE_SSH_PATH: posix(path.join(fx.root, 'empty')),
    PATH: process.platform === 'win32' ? [path.join(path.dirname(path.dirname(BASH)), 'usr', 'bin'), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(path.delimiter) : '/usr/bin:/bin' });
  res = await remote.precheck({ target: 'me@ok.example', dir: '~/proj' }, { sshPath: SSH_FAKE, env: noPath });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.match(res.command, /\.local\/bin\/codeagentcli$/);
  assert.match(res.steps[2].detail, /codeagentcli/);
  fs.rmSync(path.join(local, 'codeagentcli'));
  res = await remote.precheck({ target: 'me@ok.example', dir: '~/proj' }, { sshPath: SSH_FAKE, env: noPath });
  assert.equal(res.code, 'no-codeagent');
  assert.match(res.message, /PATH 和常见安装目录/);
  assert.match(res.hint, /codeagent auth login/);
  fs.mkdirSync(path.join(fx.root, '.cac'));
  fs.writeFileSync(path.join(fx.root, '.cac', '.credentials.json'), '{"claudeAiOauth":{}}');
  res = await remote.precheck({ target: 'me@ok.example', dir: '~/proj' }, { sshPath: SSH_FAKE, env: fx.env });
  assert.equal(res.steps[3].state, 'ok');
  res = await remote.precheck({ target: 'me@ok.example', dir: '~/nope' }, { sshPath: SSH_FAKE, env: fx.env });
  assert.deepEqual(res.steps.map(s => s.state), ['ok', 'fail', 'skip', 'skip', 'skip']);
  res = await remote.precheck({ target: 'me@pw.example', dir: '~/proj' }, { sshPath: SSH_FAKE, env: fx.env });
  assert.equal(res.code, 'auth');
  assert.equal(res.steps[0].action, 'setup-key');
});

test('帮我配免密（替身远端）：密码错报密码不对；对了放上钥匙、之后后台免密登录、重复配不重复追加', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const opts = { sshPath: SSH_FAKE, env: fx.env };
  let res = await remote.setupKey({ target: 'me@pw.example', password: 'wrong' }, opts);
  assert.equal(res.code, 'bad-password', JSON.stringify(res));
  assert.equal(res.keyCreated, fs.existsSync(KEYGEN), '本机没有钥匙时先生成一把');
  assert.equal(fx.authorized(), '');
  res = await remote.setupKey({ target: 'me@pw.example', password: 'secret' }, opts);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.passwordOnly, undefined);
  assert.equal(res.keyCreated, false);
  const pub = fs.readFileSync(path.join(fx.local, '.ssh', 'id_ed25519.pub'), 'utf8').trim();
  assert.equal(fx.authorized().trim(), pub);
  assert.equal(authPty.passwordVault.has('me@pw.example'), false, '配好免密后不留密码');
  const check = await remote.precheck({ target: 'me@pw.example', dir: '~/proj' }, opts);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(check.auth, 'key');
  res = await remote.setupKey({ target: 'me@pw.example', password: 'secret' }, opts);
  assert.equal(res.ok, true);
  assert.equal(res.keyCreated, false);
  assert.equal(fx.authorized().trim().split('\n').length, 1, '同一把钥匙不重复追加');
  // 记日志的地方都不出现密码。
  assert.doesNotMatch(fs.readFileSync(path.join(fx.root, 'ssh.log'), 'utf8'), /secret/);
});

test('只能密码登录的服务器：本次运行记在内存、检查与会话都走伪终端；Hub 重启（内存清空）后报要输密码；验证码直接停', { skip: !hasBash && '没有 Git Bash' }, async t => {
  const fx = fakeRemote(t);
  const opts = { sshPath: SSH_FAKE, env: fx.env };
  let res = await remote.setupKey({ target: 'me@pwonly.example', password: 'secret' }, opts);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.passwordOnly, true);
  assert.equal(authPty.passwordVault.get('me@pwonly.example'), 'secret');
  const check = await remote.precheck({ target: 'me@pwonly.example', dir: '~/proj' }, opts);
  assert.equal(check.ok, true, JSON.stringify(check));
  assert.equal(check.auth, 'password');

  const host = remote.createRemoteHost({ target: 'me@pwonly.example', dir: '~/proj', auth: 'password', sshPath: SSH_FAKE, env: fx.env, readyTimeoutMs: 30000 });
  await host.ensure();
  assert.ok(host.port > 0 && host.proc?.pty, '会话的 ssh 跑在伪终端里');
  await host.stop();

  authPty.passwordVault.clear();
  const again = remote.createRemoteHost({ target: 'me@pwonly.example', dir: '~/proj', auth: 'password', sshPath: SSH_FAKE, env: fx.env });
  await assert.rejects(again.ensure(), error => error.code === 'need-password' && /要输密码/.test(error.message));
  await again.stop();

  res = await remote.setupKey({ target: 'me@otp.example', password: 'secret' }, opts);
  assert.equal(res.code, 'otp');
  assert.equal((await remote.setupKey({ target: 'me@pw.example', password: '' }, opts)).code, 'need-password');
});
