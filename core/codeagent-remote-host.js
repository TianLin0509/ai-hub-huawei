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
const NO_RETRY_CODES = new Set(['auth', 'hostkey', 'no-ssh', 'no-codeagent', 'old-version']);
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
  return { ok: true, remote: { target: target.label, dir, command } };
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

function baseArgs(target, { extra = [] } = {}) {
  const t = typeof target === 'string' ? parseTarget(target) : target;
  if (!t) throw new Error('服务器地址格式不对');
  return ['-o', 'BatchMode=yes', '-o', `ConnectTimeout=${CONNECT_TIMEOUT_S}`, '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', ...extra,
    ...(t.port ? ['-p', String(t.port)] : []), t.user ? `${t.user}@${t.host}` : t.host];
}

function precheckScript({ dir, command }) {
  const cmd = commandExpr(command || DEFAULT_COMMAND);
  return [
    "printf '__HUB_SSH_OK__\\n'",
    `if cd -- ${remoteDirExpr(dir)} 2>/dev/null; then printf '__HUB_DIR__%s\\n' "$(pwd)"; else printf '__HUB_NODIR__\\n'; fi`,
    // 写成 && || 形式：登录配置里开了 set -e 时命令失败也不会直接退出，退出码照样报回来。
    `v=$(${cmd} --version 2>&1) && rc=0 || rc=$?`,
    "printf '__HUB_VER_RC__%s\\n' \"$rc\"",
    "printf '%s\\n' \"$v\" | head -n 3 | sed 's/^/__HUB_VER__/'",
  ].join('; ');
}

function precheckArgs({ target, dir, command }) {
  return [...baseArgs(target, { extra: ['-T'] }), loginShell(precheckScript({ dir, command }))];
}

// 先报出远端进程号（exec 之后 serve 沿用这个号，也是它所在进程组的组号），关闭时按号精确结束。
// 已知限制：公司真机实测 serve 只认 --token 参数（不读环境变量或文件），token 会出现在远端进程命令行，
// 同一台服务器上的其他用户用 ps 可见——试点入口里写明「请勿在多人共用的服务器上使用」。
function serveArgs({ target, command, localPort, remotePort, token }) {
  const forward = `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`;
  const script = `printf '__HUB_PID__%s\\n' "$$"; exec ${commandExpr(command || DEFAULT_COMMAND)} serve --host 127.0.0.1 --port ${remotePort} --token ${token}`;
  return [...baseArgs(target, { extra: ['-tt', '-o', 'ExitOnForwardFailure=yes', '-L', forward] }), loginShell(script)];
}

// 收远端 serve：断开 ssh 时它随挂断信号退出；这里再按记下的远端进程号补一刀。
// 进程号可能已被服务器上别的进程复用：先读 /proc/<号>/cmdline，确认还是那一代 serve（含本次 --port 与随机 --token）才结束
// （它是 exec 链的组长，整组一起收；组不在再单个）。没有 /proc 的系统（macOS 等）只靠挂断信号，不补刀。
function cleanupArgs({ target, pid, token, port }) {
  const n = Number(pid), p = Number(port);
  if (!(Number.isInteger(n) && n > 1)) throw new Error('远端进程号无效');
  if (!/^[a-f0-9]{16,128}$/.test(String(token || ''))) throw new Error('远端 serve 口令无效');
  if (!(Number.isInteger(p) && p > 0 && p < 65536)) throw new Error('远端端口无效');
  const check = `tr '\\000' ' ' < /proc/${n}/cmdline 2>/dev/null | grep -qF -- '--port ${p} --token ${token}'`;
  return [...baseArgs(target, { extra: ['-T'] }), `if ${check}; then kill -TERM -- -${n} 2>/dev/null || kill -TERM ${n} 2>/dev/null; fi; true`];
}

// ssh 失败按原因分类，给一句人话 + 下一步。code 供界面与测试判断。
const KEY_HINT = '在本机终端运行 ssh-keygen -t ed25519（一路回车），再运行 ssh-copy-id 用户名@主机（Windows 没有 ssh-copy-id 时，把 %USERPROFILE%\\.ssh\\id_ed25519.pub 的内容追加到服务器 ~/.ssh/authorized_keys），然后回来点「检查连接」。';
function classifySshFailure({ code, output = '', spawnError = '' } = {}) {
  const text = String(output || '');
  if (spawnError && /ENOENT/.test(spawnError)) return { code: 'no-ssh', message: '本机没找到 ssh 客户端', hint: '在 Windows「设置 → 系统 → 可选功能」里添加「OpenSSH 客户端」后重试。' };
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/i.test(text)) return { code: 'hostkey', message: '服务器的主机指纹和上次记住的不一致，已拦下', hint: '确认服务器确实重装或换过机器后，在本机终端运行 ssh-keygen -R <主机> 删掉旧指纹，再点「检查连接」。' };
  if (/Permission denied|Authentication failed|Too many authentication failures|no supported authentication methods/i.test(text)) return { code: 'auth', message: '认证失败：服务器没接受本机的 SSH 密钥（试点版只支持密钥登录）', hint: KEY_HINT };
  if (/Could not resolve hostname|Name or service not known|No such host is known|nodename nor servname/i.test(text)) return { code: 'dns', message: '找不到这台服务器（主机名解析失败）', hint: '检查主机名拼写，或改填 IP 地址。' };
  if (/Connection refused/i.test(text)) return { code: 'refused', message: '连不上：服务器拒绝连接（SSH 端口没开或端口号不对）', hint: '确认 SSH 端口（默认 22），非默认端口写成 用户名@主机:端口。' };
  if (/timed out|Operation timed out|Connection timed out/i.test(text)) return { code: 'timeout', message: `连不上：${CONNECT_TIMEOUT_S} 秒内没有响应`, hint: '确认本机能访问这台服务器（内网、VPN、防火墙），再点「检查连接」。' };
  if (/No route to host|Network is unreachable|Connection reset|Connection closed by/i.test(text)) return { code: 'unreachable', message: '连不上：网络不通或连接被对方断开', hint: '确认网络和服务器状态后重试。' };
  if (/remote port forwarding failed|local port forwarding failed|cannot listen to port|Address already in use/i.test(text)) return { code: 'forward', message: '端口转发没建起来', hint: '稍后重试；反复出现时检查服务器 sshd 是否允许端口转发（AllowTcpForwarding）。' };
  if (/Unknown command:? *serve|unknown command "serve"/i.test(text)) return { code: 'old-version', message: '远端 CodeAgent 版本太旧，不支持 serve', hint: '在服务器上升级 CodeAgent 后重试。' };
  if (/command not found|not found|No such file or directory/i.test(text)) return { code: 'no-codeagent', message: '远端没找到 CodeAgent', hint: '在服务器上安装 CodeAgent；已安装但不在 PATH 里时，在「远端 CodeAgent 命令」里填完整路径。' };
  const last = text.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  return { code: 'ssh-failed', message: `SSH 连接失败${code != null ? `（退出码 ${code}）` : ''}${last ? `：${last.slice(0, 160)}` : ''}`, hint: '确认在本机终端里 ssh 用户名@主机 能直接登录（不用输密码）后重试。' };
}

function runSsh(sshPath, args, { timeoutMs = PRECHECK_TIMEOUT_MS, env = process.env, spawnImpl = spawn } = {}) {
  return new Promise(resolve => {
    let out = '', done = false, child;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); resolve({ ...result, output: out }); };
    try { child = spawnSsh(spawnImpl, sshPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env }); }
    catch (error) { finish({ code: null, spawnError: error.code || error.message }); return; }
    const timer = setTimeout(() => { try { serve.killTree(child.pid); } catch { /* 已退出 */ } finish({ code: null, timedOut: true }); }, timeoutMs);
    const take = chunk => { out = (out + chunk.toString('utf8')).slice(-16384); };
    child.stdout?.on('data', take); child.stderr?.on('data', take);
    child.once('error', error => finish({ code: null, spawnError: error.code || error.message }));
    child.once('close', code => finish({ code }));
  });
}

// 连通预检：一次 ssh 查清能不能登录、目录在不在（解析成绝对路径）、远端 CodeAgent 能不能跑。
async function precheck(input, { sshPath, env = process.env, timeoutMs = PRECHECK_TIMEOUT_MS, spawnImpl } = {}) {
  const norm = normalizeRemote(input);
  if (!norm.ok) return { ok: false, code: 'input', message: norm.error, hint: '' };
  const { target, dir, command } = norm.remote;
  const bin = sshPath || defaultSshPath(env);
  const res = await runSsh(bin, precheckArgs({ target, dir, command }), { timeoutMs, env, spawnImpl });
  const lines = res.output.split(/\r?\n/);
  const pick = prefix => lines.filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length).trim());
  if (res.timedOut) return { ok: false, code: 'timeout', message: `检查超时（${Math.round(timeoutMs / 1000)} 秒没完成）`, hint: '确认网络后重试；登录很慢的服务器可以再点一次。' };
  if (!lines.some(line => line.startsWith('__HUB_SSH_OK__'))) return { ok: false, ...classifySshFailure(res) };
  const absDir = pick('__HUB_DIR__')[0] || '';
  if (!absDir) return { ok: false, code: 'no-dir', message: `远端目录不存在或无权进入：${dir}`, hint: '在服务器上先建好目录，或改填已有目录。' };
  const rcText = pick('__HUB_VER_RC__')[0];
  if (rcText == null || rcText === '') return { ok: false, code: 'precheck-incomplete', message: '远端检查没有跑完（服务器登录脚本可能提前退出）', hint: '在服务器上检查 ~/.bash_profile、~/.bashrc 是否有 exit 或 set -e，再点「检查连接」。', dir: absDir };
  const rc = Number(rcText);
  const versionText = pick('__HUB_VER__').join(' ').trim();
  if (rc !== 0) {
    const failure = rc === 127 ? null : classifySshFailure({ code: rc, output: versionText });
    if (rc === 127 || failure.code === 'no-codeagent') return { ok: false, code: 'no-codeagent', message: '远端没找到 CodeAgent', hint: '在服务器上安装 CodeAgent；已安装但不在 PATH 里时，在「远端 CodeAgent 命令」里填完整路径（如 ~/.local/bin/codeagent）。', dir: absDir };
    return { ok: false, code: 'codeagent-failed', message: `远端 CodeAgent 运行出错（退出码 ${rc}）${versionText ? '：' + versionText.slice(0, 160) : ''}`, hint: '在服务器上运行一次 codeagent --version 看看报错。', dir: absDir };
  }
  const version = (versionText.match(/\d+\.\d+(?:\.\d+)*/) || [''])[0];
  return { ok: true, target, dir: absDir, command, version: version || versionText.slice(0, 60) };
}

// 远端报出的 serve 进程号：输出按块到达，数字后面见到换行才算读完（防止 43210 被截成 432 记下）。
function parseHubPid(text) {
  const m = String(text || '').match(/__HUB_PID__(\d+)\r?\n/);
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
  constructor({ target, dir, command = DEFAULT_COMMAND, sshPath, env = process.env, spawnImpl = spawn, readyTimeoutMs = READY_TIMEOUT_MS,
    reconnectBaseMs = RECONNECT_BASE_MS, reconnectMaxDelayMs = RECONNECT_MAX_DELAY_MS, reconnectMax = RECONNECT_MAX, remotePortFn = randomRemotePort, cleanupTimeoutMs = 8000 } = {}) {
    super();
    this.setMaxListeners(0);
    const norm = normalizeRemote({ target, dir, command });
    if (!norm.ok) throw new Error(norm.error);
    // 验收脚本可用 AI_HUB_REMOTE_RECONNECT_MS=首次间隔,最长间隔,次数 缩短退避（默认 3000,30000,6）。
    const tune = String(env?.AI_HUB_REMOTE_RECONNECT_MS || '').split(',').map(Number);
    if (tune.length === 3 && tune.every(n => Number.isInteger(n) && n >= 0)) [reconnectBaseMs, reconnectMaxDelayMs, reconnectMax] = tune;
    Object.assign(this, norm.remote, { sshPath: sshPath || defaultSshPath(env), env, spawnImpl, readyTimeoutMs, reconnectBaseMs, reconnectMaxDelayMs, reconnectMax, remotePortFn, cleanupTimeoutMs });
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
    const args = serveArgs({ target: this.target, command: this.command, localPort, remotePort, token });
    let exited = false, ready = false, spawnError = '', output = '';
    const proc = spawnSsh(this.spawnImpl, this.sshPath, args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.env });
    let pidSeen = false;
    const take = chunk => {
      output = (output + chunk.toString('utf8')).slice(-OUTPUT_KEEP); this.output = output;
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
      this._lost(classifySshFailure({ code, output }));
    });
    Object.assign(this, { proc, port: localPort, remotePort, token });
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline && !exited && !this.stopped) {
      const res = await serve.request(localPort, token, serve.HEALTH_PATH, { timeoutMs: 3000 });
      // 只认 serve 健康接口 2xx：401 等说明转发口后面不是本次这台 serve（远端口撞了别人的服务），不算就绪。
      if (res.status >= 200 && res.status < 300) { ready = true; this.failure = null; this.emit('connected', { target: this.target, localPort, remotePort }); return this; }
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (this.proc === proc) this.proc = null;
    if (!exited) await serve.killTree(proc.pid);
    // 等 ssh 吐完最后的报错再分类。
    if (!spawnError) await new Promise(resolve => setTimeout(resolve, 50));
    const info = this.stopped ? { code: 'stopped', message: '远程连接已关闭' }
      : exited ? classifySshFailure({ code: proc.exitCode, output, spawnError })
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
    this.starting.then(() => this.emit('reconnected', { target: this.target, attempts: this.reconnectAttempt }),
      error => this._fail(error.code === 'stopped' ? reason : `${reason}（已自动重连 ${this.reconnectAttempt} 次未成功：${String(error.message || '').replace(/^远程 CodeAgent 启动失败：/, '')}）`));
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
    if (proc) await serve.killTree(proc.pid);
    return this.ensure();
  }
  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.backoffTimer); this.backoffTimer = null; const wake = this.backoffWake; this.backoffWake = null; wake?.();
    const proc = this.proc;
    this.proc = null;
    if (proc) await serve.killTree(proc.pid);
    await this._cleanupRemote();
  }
  // 远端补一刀：-tt 断开时远端通常已随挂断信号退出；这里按记下的进程号收残留，远端先核对命令行再结束。
  _takeGenerations(keepToken = '') {
    const out = this.generations.filter(g => g.token !== keepToken);
    this.generations = this.generations.filter(g => g.token === keepToken);
    return out;
  }
  async _cleanupRemote({ keepToken = '' } = {}) {
    for (const gen of this._takeGenerations(keepToken)) {
      await runSsh(this.sshPath, cleanupArgs({ target: this.target, ...gen }), { timeoutMs: this.cleanupTimeoutMs, env: this.env, spawnImpl: this.spawnImpl }).catch(() => null);
    }
  }
  stopSync() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.backoffTimer); this.backoffTimer = null; const wake = this.backoffWake; this.backoffWake = null; wake?.();
    const proc = this.proc;
    this.proc = null;
    // 只结束自己的 ssh 进程树；不按本地端口找占用者（端口可能已被无关进程占用）。
    if (proc) killSshTreeSync(proc.pid);
    // Hub 退出路径不能等：后台起一条清理 ssh，不随 Hub 退出。
    for (const gen of this._takeGenerations()) {
      try { spawnSsh(this.spawnImpl, this.sshPath, cleanupArgs({ target: this.target, ...gen }), { stdio: 'ignore', env: this.env, detached: false }).unref?.(); } catch { /* 起不来就算了 */ }
    }
  }
}

const liveHosts = new Set();
function createRemoteHost(options) {
  const host = new RemoteServeHost(options);
  liveHosts.add(host);
  const forget = () => liveHosts.delete(host);
  const stop = host.stop.bind(host), stopSync = host.stopSync.bind(host);
  host.stop = async () => { try { await stop(); } finally { forget(); } };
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
  cleanupArgs, killSshTreeSync, parseHubPid, remoteDirExpr, shQuote, defaultSshPath, livePids, listHosts, shutdownRemoteHosts, rememberRecent, RECENT_MAX, DEFAULT_COMMAND };
