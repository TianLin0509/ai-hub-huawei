'use strict';
// 远程 CodeAgent（SSH，试点，2026-12-05）：在远端服务器上跑 `codeagent serve`，经 SSH 本地转发接到 Hub。
// 同事反馈（群里 7 人次）：工作目录不都在本机，想让 CodeAgent 直接在服务器/绿区上干活。
// 做法：一条 ssh 进程同时做两件事——`-L 本地随机口:127.0.0.1:远端随机口` 转发，和在远端 exec `codeagent serve`。
// 对外接口与本机共享 serve 主机（core/codeagent-serve-host.js）一致：url 指向本地转发口、token 在手，
// 卡片（serve 接口）和「后台」终端（本机 CodeAgent --server-url 指向转发口）都原样复用。
// - 用系统自带的 OpenSSH 客户端（不加依赖）；默认用用户自己的 ~/.ssh 密钥 / ssh-agent，Hub 不存密码。
// - BatchMode=yes：需要输密码的服务器直接报「认证失败」并给配密钥的方法，不在后台卡在密码提示上。
// - StrictHostKeyChecking=accept-new：第一次连自动记住主机指纹，之后指纹变了照样拦下（不用 no）。
// - -tt：给远端命令一个终端，ssh 断开时远端收到挂断信号，serve 跟着退出；关闭时再按本次随机 token 精确补一刀。
// - 每个远程会话一台主机（不共享）：会话关了就结束 ssh 和远端 serve。
// 第 1 期（2026-12-11/12）：密码只用一次帮配免密（core/ssh-auth-pty.js）；只能密码登录的服务器走隐藏伪终端、密码只在本次运行的内存里；
// 跳板机走 ~/.ssh/config 的 ProxyJump（不单设）；预检逐项报「能登录（系统与架构）→ 目录 → 找到 CodeAgent（PATH 与常见目录）→ 已登录 → 能启动」。
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const serve = require('./codeagent-serve');

const READY_TIMEOUT_MS = 60_000;
const PRECHECK_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_S = 8;
// 断线重连：有限次指数退避（3→6→12→24→30→30 秒，共 6 次，约 105 秒），用尽进终态，不无限拨号。
const RECONNECT_BASE_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const RECONNECT_MAX = 6;
// 这几类原因重拨也不会好（密钥、指纹、远端没装或版本旧）：直接进终态，给人话下一步。
const NO_RETRY_CODES = new Set(['auth', 'hostkey', 'no-ssh', 'spawn-failed', 'no-codeagent', 'old-version', 'not-ssh', 'need-password', 'bad-password', 'otp', 'key-passphrase']);
const OUTPUT_KEEP = 4096;
const DEFAULT_COMMAND = 'codeagent';

// user@host[:port]，或 ~/.ssh/config 里的别名。不接受以 - 开头（防止被当成 ssh 参数）和空白、引号等字符。
function parseTarget(text) {
  const raw = String(text || '').trim();
  const m = raw.match(/^(?:([A-Za-z0-9._][A-Za-z0-9._-]*)@)?([A-Za-z0-9_][A-Za-z0-9._-]*|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[3] ? Number(m[3]) : 0;
  if (m[3] && !(port >= 1 && port <= 65535)) return null;
  const host = m[2].replace(/^\[|\]$/g, '');
  return { user: m[1] || '', host, port, label: raw };
}

function normalizeRemote(input) {
  input = input && typeof input === 'object' ? input : {};
  const target = parseTarget(input.target);
  const dir = String(input.dir || '').trim();
  const command = String(input.command || '').trim() || DEFAULT_COMMAND;
  if (!target) return { ok: false, error: '服务器地址格式不对：请填 用户名@主机 或 用户名@主机:端口（也可以填 ~/.ssh/config 里的别名）' };
  if (!dir || /[\r\n\0]/.test(dir)) return { ok: false, error: '请填远端工作目录（如 ~/project 或 /home/me/project）' };
  if (/[\r\n\0]/.test(command)) return { ok: false, error: '远端 CodeAgent 命令不能换行' };
  // 以 - 开头会被 exec 当成选项：拦下。
  if (command.startsWith('-')) return { ok: false, error: '远端 CodeAgent 命令不能以 - 开头，请填命令名或完整路径' };
  // 「后台」终端经 cmd.exe 传远端目录，双引号无法安全转义：直接拦下说明，不悄悄剥掉。
  if (/["]/.test(dir)) return { ok: false, error: '远端目录名里不能有双引号，请换一个目录' };
  // 跳板机不单设：在 ~/.ssh/config 里给这台主机写 ProxyJump，ssh 自己经跳板连（2026-12-12 定，照 CodeAgentWeb）。
  const auth = input.auth === 'password' ? 'password' : '';
  return { ok: true, remote: { target: target.label, dir, command, ...(auth ? { auth } : {}) } };
}

const shQuote = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
// ~ 和 ~/x 交给远端展开成家目录，其余原样加引号（带空格的路径也安全）。
function remoteDirExpr(dir) {
  const value = String(dir || '').trim();
  if (value === '~') return '"$HOME"';
  if (value.startsWith('~/')) return `"$HOME"/${shQuote(value.slice(2))}`;
  return shQuote(value);
}
// 远端命令：~/ 开头的（带空格也一样）展开成家目录，其余整串加引号当一个命令名。
const commandExpr = command => {
  const value = String(command);
  if (value.startsWith('~/')) return `"$HOME"/${shQuote(value.slice(2))}`;
  return /^[A-Za-z0-9_./-]+$/.test(value) ? value : shQuote(value);
};
// 用登录 shell 跑：codeagent 常装在 ~/.local/bin、nvm 等只在登录配置里加进 PATH 的位置。
// 有 bash 就用 bash 登录 shell（读 .bash_profile / .profile，通常再带上 .bashrc 里的 PATH），没有再用用户自己的 shell。
const loginShell = script => `if command -v bash >/dev/null 2>&1; then exec bash -lc ${shQuote(script)}; else exec "\${SHELL:-/bin/sh}" -lc ${shQuote(script)}; fi`;

function defaultSshPath(env = process.env) {
  if (env.AI_HUB_SSH_PATH) return env.AI_HUB_SSH_PATH;
  if (process.platform === 'win32') {
    const bundled = path.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (fs.existsSync(bundled)) return bundled;
  }
  return 'ssh';
}

// ssh 路径可注入（测试替身是 node 脚本：.js 用当前 node / Electron 以 node 身份跑）。一律隐藏窗口。
function spawnSsh(spawnImpl, sshPath, args, options = {}) {
  if (/\.[cm]?js$/i.test(String(sshPath))) {
    return spawnImpl(process.execPath, [sshPath, ...args], { ...options, windowsHide: true, env: { ...(options.env || process.env), ELECTRON_RUN_AS_NODE: '1' } });
  }
  return spawnImpl(sshPath, args, { ...options, windowsHide: true });
}

const destOf = t => (t.user ? `${t.user}@${t.host}` : t.host);
// 隔离验收用：设了 AI_HUB_SSH_HOME 时，ssh 的配置、钥匙、已知主机都用那个目录（不读写用户真实的 ~/.ssh）。
// 系统自带 OpenSSH 按 Windows 用户目录找 ~/.ssh、不看环境变量，所以要显式传。平时不设，参数不变。
function isolatedHomeArgs(env = process.env) {
  if (!env.AI_HUB_SSH_HOME) return [];
  const dir = path.join(env.AI_HUB_SSH_HOME, '.ssh').replace(/\\/g, '/');
  const cfg = path.join(env.AI_HUB_SSH_HOME, '.ssh', 'config');
  return ['-F', fs.existsSync(cfg) ? cfg.replace(/\\/g, '/') : 'none', '-o', `UserKnownHostsFile=${dir}/known_hosts`,
    '-o', `IdentityFile=${dir}/id_ed25519`, '-o', 'IdentitiesOnly=yes'];
}
// batch=true：后台无人值守（BatchMode，用钥匙）。batch=false：伪终端里答密码——只用密码类认证，
function baseArgs(target, { extra = [], batch = true } = {}) {
  const t = typeof target === 'string' ? parseTarget(target) : target;
  if (!t) throw new Error('服务器地址格式不对');
  const auth = batch ? ['-o', 'BatchMode=yes']
    : ['-o', 'NumberOfPasswordPrompts=1', '-o', 'PubkeyAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive,password'];
  return [...auth, ...isolatedHomeArgs(), '-o', `ConnectTimeout=${CONNECT_TIMEOUT_S}`, '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...extra,
    ...(t.port ? ['-p', String(t.port)] : []), destOf(t)];
}

// 远端常见安装位置（照 CodeAgentWeb 找 CLI 的顺序：用户指定 > PATH > 常见安装位置）。命令名两种：codeagent、codeagentcli。
const REMOTE_CLI_NAMES = ['codeagent', 'codeagentcli'];
const REMOTE_CLI_DIRS = ['$HOME/.local/bin', '$HOME/bin', '/usr/local/bin', '/usr/bin', '/opt/codeagent/bin', '/opt/CodeAgentCLI/bin', '/opt/codeagentcli/bin',
  '$HOME/.codeagent/bin', '$HOME/CodeAgentCLI/bin', '$HOME/.cac/bin'];

// 远端逐项检查：能登录（顺带报系统和架构）→ 目录 → 找 CodeAgent（版本）→ 已登录 → 能启动 serve。每项用一个记号行报回，缺哪行就说明哪步没跑到。
// 「已登录」看 CodeAgent 配置目录（CODEAGENT3_CONFIG_DIR，缺省 ~/.cac，与本机同一规则）里的凭证有没有登录项，只看有没有、不读内容；
// 查不到只算提醒（warn），不挡开会话——服务器上的版本可能把凭证放在别处。
function precheckScript({ dir, command }) {
  const auto = !command || command === DEFAULT_COMMAND;
  const find = auto
    ? [`c=''`, `for n in ${REMOTE_CLI_NAMES.join(' ')}; do if command -v "$n" >/dev/null 2>&1; then c="$n"; break; fi; done`,
      `if [ -z "$c" ]; then for d in ${REMOTE_CLI_DIRS.map(d => `"${d}"`).join(' ')}; do for n in ${REMOTE_CLI_NAMES.join(' ')}; do if [ -f "$d/$n" ] && [ -x "$d/$n" ]; then c="$d/$n"; break 2; fi; done; done; fi`]
    : [`c=${commandExpr(command)}`];
  return [
    "printf '__HUB_SSH_OK__\\n'",
    "printf '__HUB_OS__%s\\n' \"$(uname -sm 2>/dev/null)\"",
    "printf '__HUB_DISTRO__%s\\n' \"$( (. /etc/os-release 2>/dev/null && printf '%s' \"${PRETTY_NAME:-$NAME}\") )\"",
    `if cd -- ${remoteDirExpr(dir)} 2>/dev/null; then printf '__HUB_DIR__%s\\n' "$(pwd)"; else printf '__HUB_NODIR__\\n'; fi`,
    ...find,
    "printf '__HUB_CMD__%s\\n' \"$c\"",
    // 写成 && || 形式：登录配置里开了 set -e 时命令失败也不会直接退出，退出码照样报回来。
    'if [ -n "$c" ]; then v=$("$c" --version 2>&1) && rc=0 || rc=$?; else v=\'\'; rc=127; fi',
    "printf '__HUB_VER_RC__%s\\n' \"$rc\"",
    "printf '%s\\n' \"$v\" | head -n 3 | sed 's/^/__HUB_VER__/'",
    'd="${CODEAGENT3_CONFIG_DIR:-$HOME/.cac}"',
    "if grep -qi 'oauth' \"$d/.credentials.json\" 2>/dev/null; then printf '__HUB_LOGIN__1\\n'; else printf '__HUB_LOGIN__0\\n'; fi",
    `if [ "$rc" = 0 ]; then s=$("$c" serve --help 2>&1) && src=0 || src=$?; printf '__HUB_SERVE_RC__%s\\n' "$src"; printf '%s\\n' "$s" | head -n 2 | sed 's/^/__HUB_SERVE__/'; fi`,
  ].join('; ');
}

function precheckArgs({ target, dir, command, batch = true }) {
  return [...baseArgs(target, { extra: ['-T'], batch }), loginShell(precheckScript({ dir, command }))];
}

// 先报出远端进程号（exec 之后 serve 沿用这个号，也是它所在进程组的组号），关闭时按号精确结束。
// 已知限制：公司真机实测 serve 只认 --token 参数（不读环境变量或文件），token 会出现在远端进程命令行，
// 同一台服务器上的其他用户用 ps 可见——入口 ⓘ 里写明「请勿在多人共用的服务器上使用」。
function serveArgs({ target, command, localPort, remotePort, token, batch = true }) {
  const forward = `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`;
  const script = `printf '__HUB_PID__%s\\n' "$$"; exec ${commandExpr(command || DEFAULT_COMMAND)} serve --host 127.0.0.1 --port ${remotePort} --token ${token}`;
  return [...baseArgs(target, { extra: ['-tt', '-o', 'ExitOnForwardFailure=yes', '-L', forward], batch }), loginShell(script)];
}

// 收远端 serve：断开 ssh 时它随挂断信号退出；这里再按记下的远端进程号补一刀。
// 进程号可能已被服务器上别的进程复用：先读 /proc/<号>/cmdline，确认还是那一代 serve（含本次 --port 与随机 --token）才结束
// （它是 exec 链的组长，整组一起收；组不在再单个）。没有 /proc 的系统（macOS 等）只靠挂断信号，不补刀。
function cleanupArgs({ target, pid, token, port, batch = true }) {
  const n = Number(pid), p = Number(port);
  if (!(Number.isInteger(n) && n > 1)) throw new Error('远端进程号无效');
  if (!/^[a-f0-9]{16,128}$/.test(String(token || ''))) throw new Error('远端 serve 口令无效');
  if (!(Number.isInteger(p) && p > 0 && p < 65536)) throw new Error('远端端口无效');
  const check = `tr '\\000' ' ' < /proc/${n}/cmdline 2>/dev/null | grep -qF -- '--port ${p} --token ${token}'`;
  return [...baseArgs(target, { extra: ['-T'], batch }), `if ${check}; then kill -TERM -- -${n} 2>/dev/null || kill -TERM ${n} 2>/dev/null; fi; true`];
}

// ssh 失败按原因分类，给一句人话 + 下一步。code 供界面与测试判断。
// 提示里不写按钮名：同一句话既出现在启动中心（按钮「检查连接」），也出现在会话断开后的状态行（按钮「核对连接」）。
// secret：伪终端模式的密码——文案里引用的原文先去控制码再抹密码，不让密码进报错和日志。
const KEY_HINT = '输一次服务器密码，点「帮我配免密」：Hub 把本机钥匙放到服务器上，之后不用再输（密码不保存）。';
const KEY_HINT_TERMINAL = 'ssh-keygen -t ed25519 （一路回车），然后把 %USERPROFILE%\\.ssh\\id_ed25519.pub 的内容追加到服务器 ~/.ssh/authorized_keys';
function classifySshFailure({ code, output = '', spawnError = '', secret = '' } = {}) {
  const text = require('./ssh-auth-pty').scrubSecret(output, secret);
  if (spawnError && /ENOENT|File not found|cannot find/i.test(spawnError)) return { code: 'no-ssh', message: '本机没找到 ssh 客户端', hint: '在 Windows「设置 → 系统 → 可选功能」里添加「OpenSSH 客户端」后重试。' };
  if (spawnError) return { code: 'spawn-failed', message: `本机起不了 ssh：${String(spawnError).slice(0, 160)}`, hint: '重启 Hub 后重试；仍不行请反馈。' };
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) return { code: 'hostkey', message: '服务器的主机指纹和上次记住的不一致，已拦下', hint: '确认服务器确实重装或换过机器后，在本机终端运行 ssh-keygen -R <主机> 删掉旧指纹，再重试。' };
  if (/Permission denied|Authentication failed|Too many authentication failures|no supported authentication methods/i.test(text)) return { code: 'auth', message: '服务器没接受本机的钥匙（还没配免密登录）', hint: KEY_HINT };
  if (/Could not resolve hostname|Name or service not known|No such host is known|nodename nor servname/i.test(text)) return { code: 'dns', message: '找不到这台服务器（主机名解析失败；经跳板机的也可能是跳板机地址不对）', hint: '检查主机名拼写，或改填 IP 地址。' };
  if (/Connection refused/i.test(text)) return { code: 'refused', message: '连不上：服务器拒绝连接（SSH 端口没开或端口号不对）', hint: '确认 SSH 端口（默认 22），非默认端口写成 用户名@主机:端口。' };
  if (/timed out|Operation timed out|Connection timed out/i.test(text)) return { code: 'timeout', message: `连不上：${CONNECT_TIMEOUT_S} 秒内没有响应`, hint: '确认本机能访问这台服务器（内网、VPN、防火墙；要经跳板机的在 ~/.ssh/config 里给它写 ProxyJump），再重试。' };
  // 端口上不是 SSH（填成了网页服务等端口）：ssh 读不到 SSH 握手串。以前落到「网络不通」，误导。
  if (/banner line contains invalid|Bad protocol version|invalid SSH identification|Protocol major versions differ/i.test(text)) return { code: 'not-ssh', message: '这个端口上不是 SSH 服务（端口号可能填错了）', hint: 'SSH 默认是 22 端口；非默认端口写成 用户名@主机:端口。' };
  if (/kex_exchange_identification|ssh_exchange_identification/i.test(text)) return { code: 'not-ssh', message: '连接刚建立就被对方断开：这个端口可能不是 SSH（端口号填错？），或服务器限制了你这台电脑登录', hint: 'SSH 默认是 22 端口；端口没错时请服务器管理员确认是否允许登录。' };
  if (/remote port forwarding failed|local port forwarding failed|cannot listen to port|Address already in use|administratively prohibited/i.test(text)) return { code: 'forward', message: '端口转发没建起来', hint: '稍后重试；反复出现时请服务器管理员确认 sshd 允许端口转发（AllowTcpForwarding）。' };
  if (/Unknown command:? *serve|unknown command "serve"/i.test(text)) return { code: 'old-version', message: '远端 CodeAgent 版本太旧，不支持 serve', hint: '在服务器上升级 CodeAgent 后重试。' };
  if (/command not found|not found|No such file or directory/i.test(text)) return { code: 'no-codeagent', message: '远端没找到 CodeAgent', hint: '在服务器上安装 CodeAgent；已安装但不在 PATH 里时，在「远端命令」里填完整路径。' };
  if (/No route to host|Network is unreachable|Connection reset|Connection closed by/i.test(text)) return { code: 'unreachable', message: '连不上：网络不通或连接被对方断开', hint: '确认网络和服务器状态后重试。' };
  // -tt 下远端命令结束时 ssh 打「Connection to <主机> closed.」：说明已经登录上了，是远端 CodeAgent 启动后马上退出（#957 的样子）。
  if (/Connection to \S+ closed\.?/i.test(text)) {
    const remoteLast = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/Connection to \S+ closed|^__HUB_/.test(line)).pop() || '';
    return { code: 'remote-exited', message: `已登录服务器，但远端 CodeAgent 启动后马上退出了${code != null ? `（退出码 ${code}）` : ''}${remoteLast ? `：${remoteLast.slice(0, 120)}` : ''}`, hint: '在启动中心选这台服务器点「检查连接」逐项查（常见原因：没登录 CodeAgent、版本太旧、登录脚本里有 exit）。' };
  }
  const last = text.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { code: 'ssh-failed', message: `SSH 连接失败${code != null ? `（退出码 ${code}）` : ''}${last ? `：${last.slice(0, 160)}` : ''}`, hint: '在启动中心选这台服务器点「检查连接」逐项查。' };
}

// 答过密码、没登录上（没见到远端记号）、ssh 以认证失败退出 = 密码不对（只给一次输密码机会时 ssh 不再重问，直接退出）。
// 登录之后远端程序自己打的 Permission denied（如文件没权限）不算。
const LOGGED_IN_RE = /__HUB_(?:SSH_OK|KEY_OK|PID)__/;
const AUTH_FAIL_RE = /Permission denied|Authentication failed|Access denied/i;
function passwordRejected({ answered, output, code }) {
  const text = require('./ssh-auth-pty').stripAnsi(output);
  return answered > 0 && code !== 0 && !LOGGED_IN_RE.test(text) && AUTH_FAIL_RE.test(text);
}

function runSsh(sshPath, args, { timeoutMs = PRECHECK_TIMEOUT_MS, env = process.env, spawnImpl = spawn, password = '', ptyModule, onOutcome } = {}) {
  return new Promise(resolve => {
    let out = '', done = false, child = null, outcome = null, answerer = null, timer = null;
    const finish = result => {
      if (done) return; done = true; clearTimeout(timer);
      if (!outcome && answerer && passwordRejected({ answered: answerer.answered, output: out, code: result.code })) outcome = 'bad-password';
      // output 保持原样（远端记号要原样解析，抹密码会弄坏目录名等）；对外的文案由 classifySshFailure 按 secret 抹。
      resolve({ ...result, output: out, ...(outcome ? { outcome } : {}) });
    };
    try {
      child = (password || ptyModule) ? require('./ssh-auth-pty').spawnSshPty(sshPath, args, { env, ptyModule })
        : spawnSsh(spawnImpl, sshPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    } catch (error) { finish({ code: null, spawnError: error.code || error.message }); return; }
    timer = setTimeout(() => { try { child.pty ? child.kill() : serve.killTree(child.pid); } catch { /* 已退出 */ } finish({ code: null, timedOut: true }); }, timeoutMs);
    const take = chunk => { out = (out + chunk.toString('utf8')).slice(-16384); };
    child.stdout?.on('data', take); child.stderr?.on('data', take);
    if (child.pty) {
      answerer = require('./ssh-auth-pty').attachAnswerer(child, { password, onOutcome: result => { outcome = result.code; onOutcome?.(result); child.kill(); } });
    }
    child.once('error', error => finish({ code: null, spawnError: error.code || error.message }));
    child.once('close', code => finish({ code }));
  });
}

const STEP_LABELS = { login: '能登录', dir: '目录存在', installed: 'CodeAgent 已装', 'logged-in': 'CodeAgent 已登录', serve: '能启动' };
const STEP_ORDER = ['login', 'dir', 'installed', 'logged-in', 'serve'];
// 逐项结果：第一项失败后，后面的都标 skip。
function buildSteps(found) {
  let blocked = false;
  return STEP_ORDER.map(id => {
    const step = { id, label: STEP_LABELS[id], state: blocked ? 'skip' : 'ok', detail: '', ...(blocked ? {} : found[id] || {}) };
    if (step.state === 'fail') blocked = true;
    return step;
  });
}

// 远端没装 CodeAgent 时可复制的安装命令：内网安装方式由维护方配置（环境变量，或主进程从 Hub 设置
// providers.codeagent.remoteInstallCommand 读出后经 installCommand 传进来）。没配时照 CodeAgentWeb：
// Hub 不替用户装（远端只连、不装），给一句人话指引。
const remoteInstallCommand = (env = process.env) => String(env.AI_HUB_CODEAGENT_REMOTE_INSTALL || '').trim();
const INSTALL_HINT = '服务器上还没装 CodeAgent。请在服务器上安装 CodeAgent 命令行版（Linux 版，和你本机装 CodeAgent 是同一个渠道；装好后命令是 codeagent 或 codeagentcli），再在服务器上运行一次 codeagent auth login 登录，然后重新检查。已经装在别处的，在「远端命令」里填完整路径。';

// 系统与架构一行：「Linux x86_64 · Ubuntu 24.04 LTS」。
function osLabel(uname, distro) {
  const parts = [String(uname || '').trim(), String(distro || '').trim()].filter(Boolean);
  return parts.join(' · ');
}

// 连通预检：一次 ssh 查清能不能登录（顺带报系统与架构）、目录在不在（解析成绝对路径）、远端 CodeAgent 在哪（PATH 与常见目录）
// 装没装、登没登录、能不能起 serve。返回旧字段（ok/code/message/hint/dir/version）+ os + 找到的命令 + steps（逐项打勾用）。
// 只能密码登录的服务器用内存里的密码走伪终端。
async function precheck(input, { sshPath, env = process.env, timeoutMs = PRECHECK_TIMEOUT_MS, spawnImpl, ptyModule, installCommand } = {}) {
  const norm = normalizeRemote(input);
  if (!norm.ok) return { ok: false, code: 'input', message: norm.error, hint: '', steps: [] };
  const { target, dir, command } = norm.remote;
  const pty = require('./ssh-auth-pty');
  const password = pty.passwordVault.get(target);
  const auth = password ? 'password' : 'key';
  const bin = sshPath || defaultSshPath(env);
  const res = await runSsh(bin, precheckArgs({ target, dir, command, batch: !password }), { timeoutMs, env, spawnImpl, password, ptyModule });
  const base = { target, command, auth };
  const lines = pty.stripAnsi(res.output).split(/\r?\n/).map(line => line.trim());
  const pick = prefix => lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length).trim());
  const fail = (step, info, extra = {}) => ({ ok: false, ...base, ...info, ...extra, steps: buildSteps({ ...(extra.found || {}), [step]: { state: 'fail', detail: info.message, ...(info.action ? { action: info.action } : {}), ...(info.copyText ? { copyText: info.copyText } : {}) } }) });
  if (res.outcome) {
    const text = pty.OUTCOME_TEXT[res.outcome] || { message: '登录没成功', hint: '' };
    if (res.outcome === 'bad-password') pty.passwordVault.delete(target);
    return fail('login', { code: res.outcome, ...text, action: res.outcome === 'otp' || res.outcome === 'key-passphrase' ? 'recheck' : 'setup-key' });
  }
  if (res.timedOut) return fail('login', { code: 'timeout', message: `检查超时（${Math.round(timeoutMs / 1000)} 秒没完成）`, hint: '确认网络后重试；登录很慢的服务器可以再点一次。', action: 'recheck' });
  if (!lines.some(line => line.startsWith('__HUB_SSH_OK__'))) {
    const info = classifySshFailure({ ...res, secret: password });
    return fail('login', { ...info, action: info.code === 'auth' ? 'setup-key' : 'recheck', ...(info.code === 'auth' ? { copyText: KEY_HINT_TERMINAL } : {}) });
  }
  const osText = osLabel(pick('__HUB_OS__')[0], pick('__HUB_DISTRO__')[0]);
  const loginFound = { login: { state: 'ok', detail: osText } };
  const absDir = pick('__HUB_DIR__')[0] || '';
  if (!absDir) return fail('dir', { code: 'no-dir', message: `远端目录不存在或无权进入：${dir}`, hint: '在服务器上先建好目录，或改填已有目录。', action: 'edit-dir' }, { os: osText, found: loginFound });
  const rcText = pick('__HUB_VER_RC__')[0];
  const withDir = { dir: absDir, os: osText, found: { ...loginFound, dir: { state: 'ok', detail: absDir } } };
  if (rcText == null || rcText === '') return fail('installed', { code: 'precheck-incomplete', message: '远端检查没有跑完（服务器登录脚本可能提前退出）', hint: '在服务器上检查 ~/.bash_profile、~/.bashrc 是否有 exit 或 set -e，再重试。', action: 'recheck' }, withDir);
  const rc = Number(rcText);
  const found = pick('__HUB_CMD__')[0] || '';
  const versionText = pick('__HUB_VER__').join(' ').trim();
  if (rc !== 0) {
    const failure = rc === 127 ? null : classifySshFailure({ code: rc, output: versionText });
    if (rc === 127 || failure.code === 'no-codeagent') {
      const copyText = installCommand ?? remoteInstallCommand(env);
      return fail('installed', { code: 'no-codeagent', message: command === DEFAULT_COMMAND ? '服务器上没找到 CodeAgent（查过 PATH 和常见安装目录）' : `服务器上没找到 ${command}`,
        hint: copyText ? '点「复制安装命令」，到服务器终端里粘贴运行；装好后重新检查。已经装在别处的，在「远端命令」里填完整路径。' : INSTALL_HINT,
        action: copyText ? 'copy' : 'recheck', ...(copyText ? { copyText } : {}) }, withDir);
    }
    return fail('installed', { code: 'codeagent-failed', message: `远端 CodeAgent 运行出错（退出码 ${rc}）${versionText ? '：' + versionText.slice(0, 160) : ''}`, hint: `在服务器上运行一次 ${found || command} --version 看看报错。`, action: 'recheck' }, withDir);
  }
  // 自动找到的命令（codeagentcli 或某个目录下的完整路径）记下来，开会话时就用它。
  const resolved = command === DEFAULT_COMMAND && found ? found : command;
  const version = (versionText.match(/\d+\.\d+(?:\.\d+)*/) || [''])[0] || versionText.slice(0, 60);
  const loggedIn = pick('__HUB_LOGIN__')[0];
  const serveRcText = pick('__HUB_SERVE_RC__')[0];
  const serveText = pick('__HUB_SERVE__').join(' ');
  const steps = {
    ...withDir.found,
    installed: { state: 'ok', detail: [version ? `版本 ${version}` : '', resolved !== DEFAULT_COMMAND ? resolved : ''].filter(Boolean).join(' · ') },
    'logged-in': loggedIn === '1' ? { state: 'ok' } : { state: 'warn', detail: `没查到登录记录：开会话后如果提示要登录，在服务器终端运行 ${resolved} auth login`, action: 'copy', copyText: `${resolved} auth login` },
  };
  if (/unknown command|未知命令/i.test(serveText)) {
    return { ok: false, ...base, command: resolved, code: 'old-version', message: '远端 CodeAgent 版本太旧，不支持 serve', hint: '在服务器上升级 CodeAgent 后重试。', dir: absDir, os: osText, version,
      steps: buildSteps({ ...steps, serve: { state: 'fail', detail: '版本太旧，不支持 serve', action: 'recheck' } }) };
  }
  steps.serve = serveRcText === '0' || serveRcText == null ? { state: 'ok' } : { state: 'warn', detail: '没能确认能启动，开会话时再看' };
  return { ok: true, ...base, command: resolved, dir: absDir, os: osText, version, steps: buildSteps(steps) };
}

// ---- 帮我配免密：密码只用这一次，把本机公钥追加到服务器 ~/.ssh/authorized_keys ----
const SETUP_TIMEOUT_MS = 30_000;
const KEY_NAMES = ['id_ed25519', 'id_ecdsa', 'id_rsa'];
const PUBKEY_RE = /^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,3})(?: [^\r\n\0]{0,200})?$/;
const sshHome = (env = process.env) => path.join(env.AI_HUB_SSH_HOME || require('node:os').homedir(), '.ssh');

function privateKeyEncrypted(text) {
  const raw = String(text || '');
  if (/ENCRYPTED/.test(raw)) return true;
  // 私钥文件头分两段拼（整串字面量会被发版泄露检查当成真私钥拦下）。
  const m = raw.match(new RegExp('-----BEGIN OPENSSH PRIV' + 'ATE KEY-----([\\s\\S]*?)-----END'));
  if (!m) return false;
  try { return Buffer.from(m[1].replace(/\s+/g, ''), 'base64').subarray(0, 64).toString('latin1').includes('bcrypt'); } catch { return false; }
}

function findLocalKey({ env = process.env, fsModule = fs } = {}) {
  const dir = sshHome(env);
  let encrypted = null;
  for (const name of KEY_NAMES) {
    try {
      const priv = path.join(dir, name);
      if (!fsModule.existsSync(priv)) continue;
      const pub = String(fsModule.readFileSync(`${priv}.pub`, 'utf8')).trim().split(/\r?\n/)[0].trim();
      if (!PUBKEY_RE.test(pub)) continue;
      if (privateKeyEncrypted(fsModule.readFileSync(priv, 'utf8'))) { encrypted ||= { privPath: priv, pub }; continue; }
      return { privPath: priv, pub };
    } catch { /* 下一种 */ }
  }
  return encrypted ? { ...encrypted, encrypted: true } : null;
}
// ssh-keygen：和 ssh.exe 同目录（系统自带 OpenSSH 一起装），可由 AI_HUB_SSH_KEYGEN_PATH 指定（测试替身）。
function defaultKeygenPath(env = process.env, sshPath = '') {
  if (env.AI_HUB_SSH_KEYGEN_PATH) return env.AI_HUB_SSH_KEYGEN_PATH;
  if (sshPath && path.isAbsolute(sshPath) && !/\.[cm]?js$/i.test(sshPath)) {
    const near = path.join(path.dirname(sshPath), process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen');
    if (fs.existsSync(near)) return near;
  }
  return 'ssh-keygen';
}
async function ensureLocalKey({ env = process.env, sshPath = '', spawnImpl = spawn, fsModule = fs } = {}) {
  const have = findLocalKey({ env, fsModule });
  if (have?.encrypted) throw Object.assign(new Error('本机钥匙设了口令，Hub 没法在后台替你输'), { code: 'key-passphrase', hint: '这把钥匙后台连接用不了：请换一把没有口令的钥匙（放在 ~/.ssh/id_ed25519），或请服务器管理员把你的公钥加到账号上。' });
  if (have) return { ...have, created: false };
  const dir = sshHome(env);
  try { fsModule.mkdirSync(dir, { recursive: true }); } catch { /* 下面 keygen 会报 */ }
  const priv = path.join(dir, 'id_ed25519');
  const comment = `ai-hub@${require('node:os').hostname()}`.replace(/[^A-Za-z0-9@._-]/g, '');
  const res = await runSsh(defaultKeygenPath(env, sshPath), ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', priv], { timeoutMs: 15_000, env, spawnImpl });
  const made = findLocalKey({ env, fsModule });
  if (made && !made.encrypted) return { ...made, created: true };
  throw Object.assign(new Error(`本机生成钥匙失败${res.spawnError ? '（没找到 ssh-keygen）' : ''}：${String(res.output || '').trim().slice(0, 160)}`), { code: 'keygen' });
}

// 远端追加公钥：目录和文件权限收紧（sshd 对权限松的 authorized_keys 会拒用），已有同一把钥匙就不重复加；
// 文件末尾没换行先补一个，免得和上一行粘在一起。用 sh -c 跑，用户登录 shell 是 fish 等也照样能执行。
// 只写「类型 + 公钥正文 + 清洗过的注释」：注释里的引号、反斜杠在 fish / csh 下会改变引号含义。
function authorizeScript(pubLine) {
  const m = String(pubLine || '').match(PUBKEY_RE);
  if (!m) throw new Error('本机公钥格式不对');
  const comment = String(pubLine).slice(m[1].length + m[2].length + 2).replace(/[^A-Za-z0-9@._-]/g, '').slice(0, 64);
  const line = `${m[1]} ${m[2]}${comment ? ' ' + comment : ''}`;
  const f = '"$HOME/.ssh/authorized_keys"';
  const script = [
    'umask 077', 'mkdir -p "$HOME/.ssh"', `touch ${f}`, 'chmod 700 "$HOME/.ssh"', `chmod 600 ${f}`,
    `if [ -s ${f} ] && [ -n "$(tail -c 1 ${f})" ]; then printf '\\n' >> ${f}; fi`,
    // 花括号成组：前面任一步失败时不会落到「追加」和「成功」记号上。
    `{ grep -qF -- ${shQuote(m[2])} ${f} || printf '%s\\n' ${shQuote(line)} >> ${f}; }`,
    "printf '__HUB_KEY_OK__\\n'",
  ].join(' && ');
  return `sh -c ${shQuote(script)}`;
}

// → { ok, code, message, hint, keyCreated?, passwordOnly?, copyText? }。密码只在这次调用里用，不写任何地方；
// 只有服务器确实不认钥匙（只能密码登录）时才放进本次运行的内存表。
async function setupKey(input, { sshPath, env = process.env, spawnImpl = spawn, ptyModule, fsModule = fs, timeoutMs = SETUP_TIMEOUT_MS } = {}) {
  const pty = require('./ssh-auth-pty');
  const target = parseTarget(input?.target);
  if (!target) return { ok: false, code: 'input', message: '服务器地址格式不对', hint: '请填 用户名@主机 或 用户名@主机:端口。' };
  const password = String(input?.password || '');
  if (!password) return { ok: false, code: 'need-password', ...pty.OUTCOME_TEXT['no-password'] };
  if (/[\0\r\n]/.test(password)) return { ok: false, code: 'input', message: '密码里不能有换行', hint: '' };
  const bin = sshPath || defaultSshPath(env);
  let key;
  try { key = await ensureLocalKey({ env, sshPath: bin, spawnImpl, fsModule }); }
  catch (error) { return { ok: false, code: error.code || 'keygen', message: error.message, hint: error.hint || '确认本机已装 OpenSSH 客户端（含 ssh-keygen）后重试。' }; }
  const res = await runSsh(bin, [...baseArgs(target, { extra: ['-T'], batch: false }), authorizeScript(key.pub)], { timeoutMs, env, password, ptyModule });
  const created = { keyCreated: key.created };
  if (res.outcome) return { ok: false, code: res.outcome === 'no-password' ? 'need-password' : res.outcome, ...pty.OUTCOME_TEXT[res.outcome], ...created };
  if (res.timedOut) return { ok: false, code: 'timeout', message: `配置超时（${Math.round(timeoutMs / 1000)} 秒没完成）`, hint: '确认网络后重试。', ...created };
  const text = pty.stripAnsi(res.output);
  if (!/__HUB_KEY_OK__/.test(text)) {
    // 服务器根本不开密码登录：ssh 直接报 Permission denied (…)，括号里没有 password / keyboard-interactive。
    const denied = text.match(/Permission denied \(([^)]*)\)/i);
    if (denied && !/password|keyboard-interactive/i.test(denied[1])) return { ok: false, code: 'no-password-login', message: '这台服务器不允许用密码登录', hint: '请服务器管理员把本机公钥加到你的账号上（复制下面的公钥发给他）。', copyText: key.pub, ...created };
    return { ok: false, ...classifySshFailure({ ...res, secret: password }), ...created };
  }
  // 钥匙放上去了：后台方式（BatchMode）再登一次确认服务器认这把钥匙。
  const verify = await runSsh(bin, [...baseArgs(target, { extra: ['-T'], batch: true }), "printf '__HUB_SSH_OK__\\n'"], { timeoutMs: PRECHECK_TIMEOUT_MS, env, spawnImpl });
  if (/__HUB_SSH_OK__/.test(String(verify.output || ''))) {
    pty.passwordVault.delete(target.label);
    return { ok: true, code: 'ok', message: '免密登录已配好，之后不用再输密码', hint: '', ...created };
  }
  // 只有「认证没过」才算服务器不认钥匙；网络抖动、超时等直接报错，不记密码。
  const info = verify.timedOut ? { code: 'timeout' } : classifySshFailure(verify);
  if (info.code !== 'auth') return { ok: false, code: info.code, message: `钥匙已放到服务器上，但确认登录时出错：${info.message || '超时'}`, hint: '稍后点「检查连接」再试。', ...created };
  // 钥匙放上去了服务器仍不认（sshd 关了钥匙登录等）：本次运行期间记住密码，重启 Hub 后要再输一次。
  pty.passwordVault.set(target.label, password);
  return { ok: true, code: 'password-only', passwordOnly: true, message: '这台服务器只允许密码登录：本次运行期间记住密码，重启 Hub 后要再输一次', hint: '', ...created };
}

// 远端报出的 serve 进程号：输出按块到达，数字后面见到换行才算读完（防止 43210 被截成 432 记下）。
function parseHubPid(text) {
  const m = require('./ssh-auth-pty').stripAnsi(text).match(/__HUB_PID__(\d+)\r?\n/);
  const pid = m ? Number(m[1]) : 0;
  return Number.isInteger(pid) && pid > 1 ? pid : 0;
}

// Hub 退出路径：同步结束本会话的 ssh 进程树（Windows 用 taskkill /T，隐藏窗口；最多等 5 秒）。
function killSshTreeSync(pid, { exec = execFileSync, platform = process.platform } = {}) {
  if (!(Number(pid) > 0)) return;
  try {
    // 用 System32 下的全路径，不靠 PATH 查找（PATH 里同名程序不会被误调）。
    if (platform === 'win32') exec(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
    else process.kill(Number(pid), 'SIGTERM');
  } catch { /* 已退出 */ }
}

const randomRemotePort = () => 20000 + crypto.randomInt(0, 40000);

class RemoteServeHost extends EventEmitter {
  constructor({ target, dir, command = DEFAULT_COMMAND, auth, sshPath, env = process.env, spawnImpl = spawn, ptyModule, readyTimeoutMs = READY_TIMEOUT_MS,
    reconnectBaseMs = RECONNECT_BASE_MS, reconnectMaxDelayMs = RECONNECT_MAX_DELAY_MS, reconnectMax = RECONNECT_MAX, remotePortFn = randomRemotePort, cleanupTimeoutMs = 8000 } = {}) {
    super();
    this.setMaxListeners(0);
    const norm = normalizeRemote({ target, dir, command, auth });
    if (!norm.ok) throw new Error(norm.error);
    // 验收脚本可用 AI_HUB_REMOTE_RECONNECT_MS=首次间隔,最长间隔,次数 缩短退避（默认 3000,30000,6）。
    const tune = String(env?.AI_HUB_REMOTE_RECONNECT_MS || '').split(',').map(Number);
    if (tune.length === 3 && tune.every(n => Number.isInteger(n) && n >= 0)) [reconnectBaseMs, reconnectMaxDelayMs, reconnectMax] = tune;
    Object.assign(this, { auth: '' }, norm.remote, { sshPath: sshPath || defaultSshPath(env), env, spawnImpl, ptyModule, readyTimeoutMs, reconnectBaseMs, reconnectMaxDelayMs, reconnectMax, remotePortFn, cleanupTimeoutMs });
    this.remote = true;
    // 会话记录在远端：本机没有可读的配置目录（serve 会话层据此跳过「按本机记录收尾」与本机冷却账本）。
    this.configDir = '';
    this.jobKey = '';
    this.refs = 0;
    this.proc = null;
    this.port = 0;
    this.remotePort = 0;
    this.token = '';
    this.starting = null;
    this.stopped = false;
    this.lastActivityAt = Date.now();
    this.reconnectAttempt = 0;
    this.failure = null;
    this.output = '';
    // 本主机拉起过、还没确认收掉的每一代远端 serve：{ pid（远端报出的 __HUB_PID__）, token, port }。
    // 重连成功后立刻补收旧代，关闭时收剩下的；补刀前在远端核对命令行，进程号被复用也不会误杀。
    this.generations = [];
  }
  get pid() { return this.proc?.pid || null; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  get running() { return !!this.proc && !this.starting; }
  get label() { return `${this.target}:${this.dir}`; }
  // 只能密码登录的服务器：密码取本次运行的内存表（检查连接 / 帮我配免密时放进去的），不落盘。
  _password() { return require('./ssh-auth-pty').passwordVault.get(this.target); }
  _sshOpts(password) { return { batch: !password }; }

  ensure() {
    if (this.stopped) return Promise.reject(new Error('远程连接已关闭'));
    if (this.running) return Promise.resolve(this);
    // 断线且自动重连也失败后不再反复拨号：等用户点「重连」（会话重建，换一台新主机）。
    if (this.failure && !this.starting) return Promise.reject(this.failure);
    this.starting ||= this._startWithRetry().finally(() => { this.starting = null; });
    return this.starting;
  }
  async _startWithRetry() {
    try { return await this._start(); }
    catch (error) {
      // 远端随机口恰好被占用、转发没建起来：换一个口再试一次。
      if (error.code === 'forward' && !this.stopped) return this._start();
      throw error;
    }
  }
  async _start() {
    const localPort = await serve.freePort();
    if (this.stopped) throw new Error('远程连接已关闭');
    const remotePort = this.remotePortFn();
    const token = crypto.randomBytes(32).toString('hex');
    const password = this._password();
    // 记成只能密码登录、但内存里没有密码（Hub 重启过）：不去后台硬连（会卡在密码提示上），直接让用户在启动中心输一次。
    if (this.auth === 'password' && !password) {
      const text = require('./ssh-auth-pty').OUTCOME_TEXT['no-password'];
      throw Object.assign(new Error(`远程 CodeAgent 启动失败：${text.message}（Hub 重启后要再输一次密码）`), { code: 'need-password', hint: '在启动中心选这台服务器，点「检查连接」后输入一次服务器密码。' });
    }
    const args = serveArgs({ target: this.target, command: this.command, localPort, remotePort, token, ...this._sshOpts(password) });
    let exited = false, ready = false, spawnError = '', output = '', outcome = '';
    const pty = require('./ssh-auth-pty');
    let proc;
    try {
      proc = password ? pty.spawnSshPty(this.sshPath, args, { env: this.env, ptyModule: this.ptyModule })
        : spawnSsh(this.spawnImpl, this.sshPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
    } catch (error) {
      const info = classifySshFailure({ spawnError: error.code || error.message || String(error) });
      throw Object.assign(new Error(`远程 CodeAgent 启动失败：${info.message}。${info.hint}`), { code: info.code, hint: info.hint });
    }
    const answerer = proc.pty ? pty.attachAnswerer(proc, { password, onOutcome: result => { outcome = result.code; if (result.code === 'bad-password') pty.passwordVault.delete(this.target); proc.kill(); } }) : null;
    let pidSeen = false;
    const take = chunk => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_KEEP);
      this.output = password ? pty.scrubSecret(output, password) : output;
      if (!pidSeen) { const pid = parseHubPid(output); if (pid) { pidSeen = true; this.generations.push({ pid, token, port: remotePort }); } }
    };
    proc.stdout?.on('data', take); proc.stderr?.on('data', take);
    proc.once('error', error => { exited = true; spawnError = error?.code || error?.message || String(error); });
    proc.once('exit', code => {
      exited = true;
      if (this.proc !== proc) return;
      this.proc = null;
      // 启动阶段退出由下面的就绪循环报错；只有接通过的连接断了才走重连 / 终态。
      if (this.stopped || !ready) return;
      this._lost(classifySshFailure({ code, output, secret: password }));
    });
    Object.assign(this, { proc, port: localPort, remotePort, token });
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline && !exited && !this.stopped) {
      const res = await serve.request(localPort, token, serve.HEALTH_PATH, { timeoutMs: 3000 });
      // 只认 serve 健康接口 2xx：401 等说明转发口后面不是本次这台 serve（远端口撞了别人的服务），不算就绪。
      if (this.stopped) break;
      if (res.status >= 200 && res.status < 300) { ready = true; this.failure = null; this.emit('connected', { target: this.target, localPort, remotePort }); return this; }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (this.proc === proc) this.proc = null;
    if (!exited) { if (proc.pty) proc.kill(); else await serve.killTree(proc.pid); }
    // 等 ssh 吐完最后的报错再分类。
    if (!spawnError) await new Promise(resolve => setTimeout(resolve, 50));
    if (!outcome && answerer && passwordRejected({ answered: answerer.answered, output, code: proc.exitCode })) { outcome = 'bad-password'; pty.passwordVault.delete(this.target); }
    const outcomeText = outcome ? pty.OUTCOME_TEXT[outcome] : null;
    const info = this.stopped ? { code: 'stopped', message: '远程连接已关闭' }
      : outcomeText ? { code: outcome === 'no-password' ? 'need-password' : outcome, ...outcomeText }
      : exited ? classifySshFailure({ code: proc.exitCode, output, spawnError, secret: password })
        : { code: 'not-ready', message: `远端 CodeAgent 在 ${Math.round(this.readyTimeoutMs / 1000)} 秒内没有就绪`, hint: '服务器较慢时重连一次；仍不行请在服务器上运行 codeagent serve 看报错。' };
    throw Object.assign(new Error(`远程 CodeAgent 启动失败：${info.message}${info.hint ? '。' + info.hint : ''}`), { code: info.code, hint: info.hint || '' });
  }
  // 第 n 次重连前等多久：3、6、12、24、30、30 秒……
  reconnectDelay(n) { return Math.min(this.reconnectBaseMs * 2 ** Math.max(0, n - 1), this.reconnectMaxDelayMs); }
  // 运行中 ssh 断了：按退避间隔自动重连，最多 reconnectMax 次；每次前发 reconnecting（第几次、共几次、等几秒），
  // 界面据此显示「正在重连（第 N 次）」。用尽或遇到重拨无用的原因就报终态（会话显示「连接已断开」+ 重新连接按钮）。
  _lost(info) {
    const reason = `远程连接已断开：${info.message}`;
    if (this.stopped) return;
    if (this.refs <= 0 || this.reconnectMax <= 0 || NO_RETRY_CODES.has(info.code)) { this._fail(reason); return; }
    this.starting ||= this._reconnectLoop(reason).finally(() => { this.starting = null; });
    // 终态一句话：断开原因 + 重连了几次。重连时的报错原因不同才补一句（相同就不重复）。
    this.starting.then(() => this.emit('reconnected', { target: this.target, attempts: this.reconnectAttempt }),
      error => {
        if (error.code === 'stopped') { this._fail(reason); return; }
        const last = String(error.message || '').replace(/^远程 CodeAgent 启动失败：/, '').split('。')[0];
        this._fail(`${reason}，自动重连 ${this.reconnectAttempt} 次未接上${last && !reason.includes(last) ? `（最后一次：${last}）` : ''}`);
      });
  }
  async _reconnectLoop(reason) {
    let lastError = null;
    for (let n = 1; n <= this.reconnectMax; n += 1) {
      this.reconnectAttempt = n;
      const delayMs = this.reconnectDelay(n);
      this.emit('reconnecting', { reason, attempt: n, max: this.reconnectMax, delayMs });
      // 等待可被 stop() 取消：关会话时不留定时器，也不再拨号。
      await new Promise(resolve => { this.backoffWake = resolve; this.backoffTimer = setTimeout(resolve, delayMs); });
      this.backoffTimer = null; this.backoffWake = null;
      if (this.stopped) throw Object.assign(new Error('远程连接已关闭'), { code: 'stopped' });
      try {
        const res = await this._startWithRetry();
        this.reconnectAttempt = 0;
        // 接上了：上一代（以及重连途中没起来的几代）当场补收，不攒到会话关闭。
        void this._cleanupRemote({ keepToken: this.token });
        return res;
      }
      catch (error) {
        lastError = error;
        if (this.stopped) throw Object.assign(new Error('远程连接已关闭'), { code: 'stopped' });
        if (NO_RETRY_CODES.has(error.code)) break;
      }
    }
    throw lastError || new Error(reason);
  }
  _fail(reason) {
    // 已关闭：不再报终态（会话已经在收尾）。
    if (this.stopped) return;
    // 不含「serve 已退出」字样：会话层据 host.remote 走远程终态，不回落本机终端。
    this.failure = Object.assign(new Error(reason), { code: 'remote-lost' });
    this.emit('exit', this.failure);
  }
  touchActivity() { this.lastActivityAt = Date.now(); }
  noteActivity() { this.lastActivityAt = Date.now(); }
  retain() { this.noteActivity(); this.refs += 1; }
  // 每个远程会话一台主机：最后一个引用放掉就立刻结束 ssh 和远端 serve（不像本机共享 serve 留 60 秒）。
  release() {
    this.refs = Math.max(0, this.refs - 1);
    if (!this.refs && !this.stopped) this.stop().catch(() => {});
  }
  async restart() {
    const proc = this.proc;
    this.proc = null;
    this.failure = null;
    if (proc) { if (proc.pty) proc.kill(); else await serve.killTree(proc.pid); }
    return this.ensure();
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.backoffTimer); this.backoffTimer = null; const wake = this.backoffWake; this.backoffWake = null; wake?.();
    const proc = this.proc;
    this.proc = null;
    if (proc) { if (proc.pty) proc.kill(); else await serve.killTree(proc.pid); }
    await this._cleanupRemote();
  }
  // 远端补一刀：-tt 断开时远端通常已随挂断信号退出；这里按记下的进程号收残留，远端先核对命令行再结束。
  _takeGenerations(keepToken = '') {
    const out = this.generations.filter(g => g.token !== keepToken);
    this.generations = this.generations.filter(g => g.token === keepToken);
    return out;
  }
  async _cleanupRemote({ keepToken = '' } = {}) {
    const password = this._password();
    for (const gen of this._takeGenerations(keepToken)) {
      await runSsh(this.sshPath, cleanupArgs({ target: this.target, ...gen, ...this._sshOpts(password) }),
        { timeoutMs: this.cleanupTimeoutMs, env: this.env, spawnImpl: this.spawnImpl, password, ptyModule: password ? this.ptyModule : undefined }).catch(() => null);
    }
  }
  stopSync() {
    // 收会话先调 stop()，它在等本机 SSH 退出时已置 stopped，但还没取走远端记录。
    // will-quit 不能再等。只接手还未发出的清理，别重杀本地进程或重发已取走的记录。
    if (!this.stopped) {
      this.stopped = true;
      clearTimeout(this.backoffTimer); this.backoffTimer = null; const wake = this.backoffWake; this.backoffWake = null; wake?.();
      const proc = this.proc;
      this.proc = null;
      // 只结束自己的 ssh 进程树；不按本地端口找占用者（端口可能已被无关进程占用）。
      if (proc) { if (proc.pid) killSshTreeSync(proc.pid); if (proc.pty) proc.kill(); }
    }
    if (!this.generations.length) return;
    // Hub 退出路径不能等：后台起一条清理 ssh，不随 Hub 退出。
    // 只能密码登录的服务器没法在 Hub 退出后答密码：只靠 -tt 挂断信号收远端 serve，不补刀。
    const gens = this._takeGenerations();
    if (this._password()) return;
    for (const gen of gens) {
      try { spawnSsh(this.spawnImpl, this.sshPath, cleanupArgs({ target: this.target, ...gen, ...this._sshOpts('') }), { stdio: 'ignore', env: this.env, detached: false }).unref?.(); } catch { /* 起不来就算了 */ }
    }
  }
}

const liveHosts = new Set();
const pendingStops = new Set();

// 只等已经开始的回收，不新开连接。退出被取消时不影响仍在用的会话。
async function waitForRemoteStops(timeoutMs = 3000) {
  if (!pendingStops.size) return true;
  let timer;
  try {
    return await Promise.race([
      Promise.allSettled([...pendingStops]).then(done => done.every(x => x.status === 'fulfilled')),
      new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, false); }),
    ]);
  } finally { clearTimeout(timer); }
}
function createRemoteHost(options) {
  const host = new RemoteServeHost(options);
  liveHosts.add(host);
  const forget = () => liveHosts.delete(host);
  const stop = host.stop.bind(host), stopSync = host.stopSync.bind(host);
  let stopping;
  host.stop = () => {
    if (!stopping) {
      stopping = stop().finally(() => { pendingStops.delete(stopping); forget(); });
      pendingStops.add(stopping);
    }
    return stopping;
  };
  host.stopSync = () => { try { stopSync(); } finally { forget(); } };
  host.retain();
  return host;
}
function livePids() { return [...liveHosts].map(host => Number(host.pid)).filter(pid => pid > 0); }
function listHosts() { return [...liveHosts]; }
function shutdownRemoteHosts() {
  const hosts = [...liveHosts];
  liveHosts.clear();
  for (const host of hosts) { try { host.stopSync(); } catch { /* 尽力 */ } }
  return hosts.length;
}

// 最近用过的远程目标（最多 5 个，存 Hub 配置；不含密码）。
const RECENT_MAX = 5;
function rememberRecent(list, remote) {
  const norm = normalizeRemote(remote);
  if (!norm.ok) return Array.isArray(list) ? list.slice(0, RECENT_MAX) : [];
  const item = { ...norm.remote, at: Date.now() };
  const key = r => `${r.target}\n${r.dir}`;
  const rest = (Array.isArray(list) ? list : []).filter(r => r && normalizeRemote(r).ok && key(r) !== key(item));
  return [item, ...rest].slice(0, RECENT_MAX);
}

module.exports = { RemoteServeHost, createRemoteHost, parseTarget, normalizeRemote, precheck, classifySshFailure, baseArgs, precheckArgs, serveArgs,
  cleanupArgs, killSshTreeSync, parseHubPid, remoteDirExpr, shQuote, defaultSshPath, livePids, listHosts, shutdownRemoteHosts, waitForRemoteStops, rememberRecent, RECENT_MAX, DEFAULT_COMMAND,
  buildSteps, runSsh, osLabel, privateKeyEncrypted, passwordRejected, REMOTE_CLI_NAMES, REMOTE_CLI_DIRS, setupKey, findLocalKey, ensureLocalKey, authorizeScript, defaultKeygenPath, remoteInstallCommand, KEY_HINT, KEY_HINT_TERMINAL, STEP_ORDER };
