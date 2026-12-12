'use strict';
// 假 ssh（远程 CodeAgent 试点的测试替身）：在本机模拟「一台远端服务器」。
// - 认 OpenSSH 的常用参数：-o/-p/-L/-i/-l 带值，-T/-t/-tt/-N 等开关；第一个非参数是目标，其余拼成远端命令。
// - -L 127.0.0.1:本地口:127.0.0.1:远端口：本机真开监听，把连接转到 127.0.0.1:远端口（远端 = 本机）；监听失败按
//   ExitOnForwardFailure 退出 255（和真 ssh 一样的报错文字）。
// - 远端命令交给 bash 执行（FAKE_SSH_SHELL，默认 Git Bash），PATH 前面加 FAKE_SSH_PATH（放假 codeagent 的目录）。
// - 按主机名模拟失败：denied.* 认证失败、refused.* 拒绝连接、nohost.* 解析失败、slow.* 超时（都退出 255）。
// - 密码登录（第 1 期「帮我配免密」）：pw.* 要密码（FAKE_SSH_PASSWORD，默认 secret），远端 $HOME/.ssh/authorized_keys
//   （远端 HOME = FAKE_SSH_HOME）里有钥匙后也接受钥匙登录；pwonly.* 只认密码，放了钥匙也不认；otp.* 要验证码。
//   BatchMode=yes 时不问密码直接 Permission denied；否则打「password:」提示、从 stdin 读一行（伪终端里由 Hub 应答）。
// - 断线：FAKE_SSH_CTRL 目录里出现 drop-all 或 drop-<pid> 文件时，像网络断开一样结束「远端」进程树并退出 255。
// - 远端补刀（先核对 /proc/<号>/cmdline 再 kill -TERM -- -<号>）：按登记在 FAKE_SSH_CTRL/remote-pids.jsonl 的进程号、端口与 token 核对后结束那一代假 serve。
// - FAKE_SSH_LOG=<文件>：每次调用记一行 JSON（参数、远端命令、pid）。
// - FAKE_SSH_SERVE_LOG=<文件>：假 serve 的启动登记（SERVE_FAKE_LOG，含 pid、子进程 pid 与 token）。Windows 上 Git Bash 的 exec
//   会断开父子关系，进程树够不到 serve；断线和补刀都按这份登记里的 pid 精确结束（只结束 token 对得上的）。
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const args = process.argv.slice(2);
const WITH_VALUE = new Set(['-o', '-p', '-L', '-R', '-i', '-l', '-F', '-J', '-b', '-c', '-D', '-E', '-m', '-O', '-S', '-W', '-w']);
const opts = { o: [], L: [], flags: [] };
let i = 0, dest = '';
for (; i < args.length; i += 1) {
  const a = args[i];
  if (WITH_VALUE.has(a)) { const v = args[++i]; if (a === '-o') opts.o.push(v); else if (a === '-L') opts.L.push(v); else opts[a.slice(1)] = v; continue; }
  if (/^-[A-Za-z]+$/.test(a)) { opts.flags.push(a); continue; }
  dest = a; i += 1; break;
}
const remoteCommand = args.slice(i).join(' ');
const host = dest.includes('@') ? dest.split('@').pop() : dest;
const ctrl = process.env.FAKE_SSH_CTRL || '';
const log = entry => { if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + '\n'); };
log({ args, dest, remoteCommand });

const die = (text, code = 255) => { process.stderr.write(text + '\r\n', () => process.exit(code)); };
if (!dest) die('usage: ssh destination', 255);
else if (/^denied\./.test(host)) die(`${dest}: Permission denied (publickey,password).`);
else if (/^refused\./.test(host)) die(`ssh: connect to host ${host} port ${opts.p || 22}: Connection refused`);
else if (/^nohost\./.test(host)) die(`ssh: Could not resolve hostname ${host}: No such host is known. `);
else if (/^slow\./.test(host)) setTimeout(() => die(`ssh: connect to host ${host} port ${opts.p || 22}: Connection timed out`), 60_000);
else if (/^(pw|pwonly|otp)\./.test(host)) passwordLogin();
else main();

function optValue(name) {
  const hit = opts.o.map(v => String(v).split('=')).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return hit ? hit.slice(1).join('=') : '';
}
function keyAuthorized() {
  if (/^(pwonly|otp)\./.test(host) || optValue('PubkeyAuthentication').toLowerCase() === 'no') return false;
  try { return /\S/.test(fs.readFileSync(path.join(process.env.FAKE_SSH_HOME || '', '.ssh', 'authorized_keys'), 'utf8')); } catch { return false; }
}
function passwordLogin() {
  if (keyAuthorized()) { log({ auth: 'key' }); main(); return; }
  if (optValue('BatchMode').toLowerCase() === 'yes') { die(`${dest}: Permission denied (publickey,password,keyboard-interactive).`); return; }
  const want = process.env.FAKE_SSH_PASSWORD || 'secret';
  const tries = Math.max(1, Number(optValue('NumberOfPasswordPrompts') || 3));
  const otp = /^otp\./.test(host);
  let n = 0, buf = '';
  const ask = () => process.stdout.write(otp ? 'Verification code: ' : `${dest}'s password: `);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buf += chunk;
    const m = buf.match(/^([^\r\n]*)[\r\n]/);
    if (!m) return;
    buf = '';
    n += 1;
    process.stdout.write('\r\n');
    if (!otp && m[1] === want) { log({ auth: 'password' }); process.stdin.pause(); main(); return; }
    if (n >= tries) { process.stdin.pause(); die(`${dest}: Permission denied (publickey,password,keyboard-interactive).`); return; }
    process.stdout.write('Permission denied, please try again.\r\n'); ask();
  });
  ask();
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* 已退出 */ }
}

// 「远端」上带这个 token 的进程：假 serve 自己登记的 pid（和它的子进程）。
function killToken(token) {
  let killed = 0;
  const file = process.env.FAKE_SSH_SERVE_LOG;
  if (!token || !file || !fs.existsSync(file)) return killed;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
    try {
      const info = JSON.parse(line);
      if (info.opts?.token !== token) continue;
      killTree(info.pid); if (info.child) killTree(info.child); killed += 1;
    } catch { /* 记录不完整 */ }
  }
  return killed;
}

// 远端补刀 `if tr … < /proc/<号>/cmdline | grep -qF -- '--port P --token T'; then kill -TERM -- -<号> …`：
// 按远端报出的 __HUB_PID__ 查登记（ctrl/remote-pids.jsonl），只有登记里那一代的端口与 token 和命令里核对的一致才结束（模拟 /proc 核对）。
function remoteKill(command) {
  const m = command.match(/^if tr .*\/proc\/(\d+)\/cmdline .*grep -qF -- '--port (\d+) --token ([a-f0-9]+)'; then kill -TERM -- -(\d+)/);
  if (!m || m[1] !== m[4]) return false;
  let rec = null;
  const file = ctrl && path.join(ctrl, 'remote-pids.jsonl');
  if (file && fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try { const r = JSON.parse(line); if (String(r.hubPid) === m[1]) rec = r; } catch { /* 不完整 */ }
    }
  }
  const match = !!rec && rec.token === m[3] && String(rec.port) === m[2];
  log({ remoteKill: Number(m[1]), match, killed: match ? killToken(rec.token) : 0 });
  return true;
}

function dropped() { return !!ctrl && (fs.existsSync(path.join(ctrl, 'drop-all')) || fs.existsSync(path.join(ctrl, `drop-${process.pid}`))); }

function main() {
  if (remoteKill(remoteCommand)) { process.exit(0); return; }
  // 断网期间重拨：真 ssh 根本连不上，远端不会起任何进程。先拉起再收有竞态——假 serve 还没登记 token 就被跳过，成了孤儿。
  if (dropped()) { log({ dropBeforeConnect: true }); die(`ssh: connect to host ${host} port ${opts.p || 22}: Connection timed out`); return; }
  const servers = [];
  let child = null, done = false;
  const finish = code => {
    if (done) return; done = true;
    for (const server of servers) { try { server.close(); } catch { /* 已关 */ } }
    if (ctrl) { try { fs.rmSync(path.join(ctrl, `remote-${process.pid}.json`), { force: true }); } catch { /* 无所谓 */ } }
    process.exit(code);
  };
  const forwards = opts.L.map(spec => {
    const parts = spec.split(':');
    const [bindHost, localPort, toHost, toPort] = parts.length === 4 ? parts : ['127.0.0.1', ...parts];
    return { bindHost, localPort: Number(localPort), toHost, toPort: Number(toPort) };
  });
  let pending = forwards.length;
  const startRemote = () => {
    if (!remoteCommand) return; // -N：只转发
    const shell = process.env.FAKE_SSH_SHELL || 'C:\\Program Files\\Git\\bin\\bash.exe';
    const env = { ...process.env, SHELL: process.env.FAKE_SSH_REMOTE_SHELL || '/usr/bin/bash', CHERE_INVOKING: '1', MSYS2_PATH_TYPE: 'inherit' };
    if (process.env.FAKE_SSH_PATH) {
      const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
      env[key] = process.env.FAKE_SSH_PATH + path.delimiter + (env[key] || '');
    }
    if (process.env.FAKE_SSH_HOME) env.HOME = process.env.FAKE_SSH_HOME;
    child = spawn(shell, ['-c', remoteCommand], { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true, cwd: process.env.FAKE_SSH_HOME || undefined });
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    const token = (remoteCommand.match(/--token ([a-f0-9]+)/) || [])[1] || '';
    const servePort = Number((remoteCommand.match(/serve --host \S+ --port (\d+)/) || [])[1] || 0);
    // 登记远端报出的进程号与 token 的对应（补刀时按进程号找）。
    let seen = '';
    child.stdout.on('data', chunk => {
      if (seen === null) return;
      seen += chunk.toString('utf8');
      const m = seen.match(/__HUB_PID__(\d+)/);
      if (m && ctrl) { fs.appendFileSync(path.join(ctrl, 'remote-pids.jsonl'), JSON.stringify({ hubPid: Number(m[1]), token, port: servePort }) + '\n'); seen = null; }
    });
    if (ctrl) fs.writeFileSync(path.join(ctrl, `remote-${process.pid}.json`), JSON.stringify({ ssh: process.pid, child: child.pid, token, forwards }));
    child.on('exit', code => setTimeout(() => finish(code == null ? 255 : code), 50));
    child.on('error', error => die('fake ssh: ' + error.message));
  };
  for (const f of forwards) {
    const server = net.createServer(socket => {
      const upstream = net.connect(f.toPort, '127.0.0.1');
      socket.pipe(upstream); upstream.pipe(socket);
      const end = () => { socket.destroy(); upstream.destroy(); };
      socket.on('error', end); upstream.on('error', end);
    });
    server.once('error', error => die(`bind [${f.bindHost}]:${f.localPort}: ${error.code === 'EADDRINUSE' ? 'Address already in use' : error.message}\r\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${f.localPort}\r\nCould not request local forwarding.`));
    server.listen(f.localPort, f.bindHost === 'localhost' ? '127.0.0.1' : f.bindHost, () => { if (--pending === 0) startRemote(); });
    servers.push(server);
  }
  if (!forwards.length) startRemote();
  if (ctrl) {
    const timer = setInterval(() => {
      if (dropped()) {
        clearInterval(timer);
        log({ drop: true });
        // 网络断开：远端随挂断信号退出（-tt），ssh 报错退出 255。FAKE_SSH_DROP_KEEP_REMOTE=1 时远端残留（模拟没收到挂断）。
        const keep = process.env.FAKE_SSH_DROP_KEEP_REMOTE === '1';
        const token = (remoteCommand.match(/--token ([a-f0-9]+)/) || [])[1];
        if (!keep) killTree(child?.pid);
        // 已拉起、假 serve 还没登记 token 的那一刻断线：等它登记上再收（最多 5 秒），不留孤儿。
        const deadline = Date.now() + 5000;
        const sweep = () => {
          if (keep || !token || !child || killToken(token) > 0 || Date.now() > deadline) bye();
          else setTimeout(sweep, 100);
        };
        sweep();
      }
    }, 200);
    timer.unref();
    const bye = () => process.stderr.write('client_loop: send disconnect: Connection reset\r\n', () => finish(255));
  }
}
