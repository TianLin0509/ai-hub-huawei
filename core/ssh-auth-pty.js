'use strict';
// 远程 CodeAgent · 服务器密码只用一次（2026-12-11 拍板：密码只用一次，帮配好免密，不存盘；禁止钥匙登录的服务器每次弹框输）。
// 系统自带的 OpenSSH 只从终端读密码，后台 BatchMode 没法喂。这里把 ssh 放进隐藏的伪终端（node-pty，Hub 本来就带，不加依赖），
// 看见「password:」这类提示就把用户刚输的密码写进去：
// - 密码只在内存里：配免密只用一次就丢；只能密码登录的服务器放进本次运行期间的内存表（passwordVault），Hub 退出即没，不写任何文件、日志。
// - 只答两类提示：密码提示（目标机，加上 ~/.ssh/config 里 ProxyJump 跳板机的，最多答 2 次）和第一次连接的主机指纹确认（等同 accept-new）。
// - 「Permission denied, please try again」= 密码不对，立刻停，不拿同一个密码反复试（避免触发服务器锁号）。
// - 一旦看到远端「已登录」记号就停止应答：之后远端程序再打出「password:」也不会把密码写进去。
const { EventEmitter } = require('node:events');
const os = require('node:os');

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[=>]/g;
const PASSWORD_RE = /(?:password|密码)[^\r\n]{0,60}[:：]\s*$/i;
const PASSPHRASE_RE = /Enter passphrase for|passphrase for key[^\r\n]{0,120}[:：]\s*$/i;
const OTP_RE = /(?:verification code|one[- ]time|otp|token code|passcode|动态码|动态口令|验证码|短信)[^\r\n]{0,60}[:：]\s*$/i;
const HOSTKEY_RE = /continue connecting \(yes\/no(?:\/\[fingerprint\])?\)\?\s*$/i;
const RETRY_RE = /Permission denied, please try again|Access denied|Authentication failed/i;
const LOGGED_IN_RE = /__HUB_(?:SSH_OK|KEY_OK|PID)__/;
const TAIL_KEEP = 600;

const stripAnsi = text => String(text || '').replace(ANSI_RE, '').replace(/\r(?!\n)/g, '\n');

// 伪终端里的 ssh 包装成和 child_process 相近的样子（stdout 的 data、exit/close、pid、exitCode），远程主机层可以原样复用。
// node-pty（Windows 上用自带 ConPTY）几处要自己兜：
// - 进程是异步起的，刚 spawn 时 pid 还是 0：pid 用 getter 现取，Hub 退出时才能按号结束。
// - 主动 kill 后若没有尾包，读输出的后台线程不会自己收、onExit 也可能不来：kill 时当场收线程，并自己补发 exit。
// - 同一个伪终端只关一次（重复关会对同一句柄关两次）。
function spawnSshPty(sshPath, args, { env = process.env, ptyModule, cols = 240, rows = 50 } = {}) {
  const pty = ptyModule || require('node-pty');
  const isJs = /\.[cm]?js$/i.test(String(sshPath));
  // 测试替身（.js）：Electron 主程序是图形程序，放进伪终端里不出输出；验收脚本用 AI_HUB_TEST_NODE 指一个真 node。
  const file = isJs ? (env.AI_HUB_TEST_NODE || process.execPath) : sshPath;
  const argv = isJs ? [sshPath, ...args] : args;
  const childEnv = isJs ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : { ...env };
  const term = ptyModule ? pty.spawn(file, argv, { name: 'xterm', cols, rows, cwd: os.homedir(), env: childEnv })
    : require('./pty-host').spawnPty(pty, file, argv, { name: 'xterm', cols, rows, cwd: os.homedir(), env: childEnv });
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  Object.defineProperty(proc, 'pid', { enumerable: true, get: () => term.pid || term._agent?.innerPid || 0 });
  proc.exitCode = null;
  proc.pty = true;
  let exited = false, closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      // 还没就绪（一个字节都没收到）时 term.kill 只是排队，永远不执行：直接让底层结束。
      if (term._isReady === false && typeof term._agent?.kill === 'function') term._agent.kill();
      else term.kill();
    } catch { /* 已退出 */ }
    // 读的是 node-pty 内部字段：换版本后字段没了就只做 kill。
    try { term._agent?._conoutSocketWorker?.dispose?.(); } catch { /* 已收 */ }
  };
  const markExit = code => {
    if (exited) return;
    exited = true;
    proc.exitCode = code == null ? null : Number(code);
    proc.emit('exit', proc.exitCode);
    proc.emit('close', proc.exitCode);
  };
  term.onData(data => proc.stdout.emit('data', Buffer.from(String(data), 'utf8')));
  term.onExit(({ exitCode } = {}) => {
    markExit(exitCode);
    // ssh 自己退出：伪终端句柄和读输出线程也要收（不收就每检查一次漏一组）。
    setImmediate(close);
  });
  proc.write = text => { if (!exited && !closed) term.write(text); };
  proc.kill = () => {
    if (closed) return;
    close();
    // 主动结束后 onExit 不一定会来：稍等还没来就自己补发，调用方不会一直等。
    const timer = setTimeout(() => markExit(null), 300);
    timer.unref?.();
  };
  return proc;
}

// 盯着伪终端输出答提示。onOutcome 只报一次：{ code: 'bad-password' | 'otp' | 'no-password' | 'key-passphrase' }（之后由调用方结束进程）。
// 正常登录成功不报：看到远端「已登录」记号就自动停止应答；调用方也可随时调 stop()。
function attachAnswerer(proc, { password, maxPasswordPrompts = 2, onOutcome = () => {} } = {}) {
  let tail = '', answered = 0, sawRetry = false, done = false;
  const finish = code => { if (done) return; done = true; onOutcome({ code }); };
  const answer = text => { tail = ''; proc.write(text + '\r'); };
  const onData = chunk => {
    if (done) return;
    tail = (tail + stripAnsi(chunk.toString('utf8'))).slice(-TAIL_KEEP);
    if (LOGGED_IN_RE.test(tail)) { stop(); return; }
    // 测整段 tail：重试提示可能被拆成两块到达。
    // 只在答过密码之后才算「重试」（登录前的服务器横幅里也可能出现 Access denied 之类字样）。
    if (answered > 0 && RETRY_RE.test(tail)) sawRetry = true;
    const lastLine = tail.split('\n').pop();
    if (HOSTKEY_RE.test(lastLine)) { answer('yes'); return; }
    if (PASSPHRASE_RE.test(lastLine)) { finish('key-passphrase'); return; }
    if (OTP_RE.test(lastLine)) { finish('otp'); return; }
    if (!PASSWORD_RE.test(lastLine)) return;
    if (!password) { finish('no-password'); return; }
    // 答过之后又问：要么密码不对（ssh 先打 please try again），要么问的次数超过「跳板机 + 目标机」。
    if (sawRetry || answered >= maxPasswordPrompts) { finish('bad-password'); return; }
    answered += 1;
    answer(password);
  };
  function stop() { done = true; proc.stdout.removeListener('data', onData); }
  proc.stdout.on('data', onData);
  return { get answered() { return answered; }, stop };
}

// 只能密码登录的服务器：本次 Hub 运行期间记在内存里（不落盘），重启 Hub 后要再输一次。
const vault = new Map();
const vaultKey = target => String(target || '').trim();
const passwordVault = {
  set(target, password) { if (password) vault.set(vaultKey(target), String(password)); },
  get(target) { return vault.get(vaultKey(target)) || ''; },
  has(target) { return vault.has(vaultKey(target)); },
  delete(target) { vault.delete(vaultKey(target)); },
  clear() { vault.clear(); },
};

// 报错文案与日志前抹掉密码：去掉终端控制码之后再抹（控制码可能夹在回显的密码中间）。
function scrubSecret(text, password) {
  let out = stripAnsi(text);
  if (!password) return out;
  for (const part of [password, ...String(password).split(/\r?\n/)].filter(p => p && p.length >= 1)) out = out.split(part).join('***');
  return out;
}

const OUTCOME_TEXT = {
  'bad-password': { message: '密码不对，服务器没有接受', hint: '核对密码后再试一次（连续输错可能被服务器暂时锁定）。' },
  otp: { message: '这台服务器登录还要验证码（二次认证），当前版本还不支持', hint: '请找服务器管理员确认能否用钥匙登录，或先在终端里用 ssh 登录。' },
  'key-passphrase': { message: '本机钥匙设了口令，Hub 没法在后台替你输', hint: '用 ssh-agent 预先加载这把钥匙（ssh-add），或换一把没有口令的钥匙后重试。' },
  'no-password': { message: '这台服务器要输密码', hint: '在下面输入一次服务器密码，点「帮我配免密」。' },
};

module.exports = { spawnSshPty, attachAnswerer, passwordVault, stripAnsi, scrubSecret, OUTCOME_TEXT, PASSWORD_RE, PASSPHRASE_RE, OTP_RE, HOSTKEY_RE };
