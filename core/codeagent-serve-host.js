'use strict';
// 每个 CodeAgent 账号（配置目录）一个共享 serve（2026-11-22 ACP 试点）。
// 公司真机实测：同一 serve 上多个会话、多个工作目录并发正常；关闭终端不影响会话；杀掉 serve 后新 serve 能读到完整历史。
// 最后一个会话关闭后留一小段时间再关，连续开关会话不用反复等启动；Hub 退出时全部结束。
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const serve = require('./codeagent-serve');
// Windows 分层 Job Object 第 2 层（2026-11-23 P2）：每个账号的共享 serve 一个盒子（serve:<账号目录>:<代>），
// 和 PTY 会话（第 1 层）完全分开：关闭、休眠任何终端会话都不会碰到它；只在它自己退出、重启、停止时结束。
const defaultJobQos = () => require('./win32-job-qos').getWin32JobQos();

const IDLE_CLOSE_MS = 60_000;
// 共享后台生死留痕（#139，2026-12-08）：起、空闲关、意外退出各记一行（main.js 接到 logs/session-suspend.log）。
// Lite 回答到一半断掉时，用户和维护者能据此分清是 Hub 收的会话，还是共享后台自己退出了。
let lifecycleLog = null;
function setLifecycleLog(fn) { lifecycleLog = typeof fn === 'function' ? fn : null; }
function logLifecycle(event, host, extra = {}) {
  if (!lifecycleLog) return;
  try { lifecycleLog(event, { account: path.basename(String(host.configDir || '')).slice(0, 24), pid: Number(host.pid) || null, refs: host.refs, ...extra }); } catch { /* 留痕失败不影响后台 */ }
}
const READY_TIMEOUT_MS = 45_000;
const JOB_END_WAIT_MS = 3000;

class ServeHost extends EventEmitter {
  // key：登记名（共享 serve 按账号配置目录；卡片成员专用 serve 按会话，core/member-card-serve.js）。
  // settingsFile / keepHubIdentity：卡片成员专用 serve 的叠加设置与身份变量（core/codeagent-serve.js）。
  constructor({ command, configDir, configDirEnv, cwd, env, spawnImpl, idleCloseMs = IDLE_CLOSE_MS, readyTimeoutMs = READY_TIMEOUT_MS, jobQos = defaultJobQos,
    key = '', settingsFile = '', settingsKey = '', keepHubIdentity = false }) {
    super();
    this.setMaxListeners(0);
    Object.assign(this, { command, configDir, configDirEnv, cwd, env, spawnImpl, idleCloseMs, readyTimeoutMs, jobQos, settingsFile, settingsKey, keepHubIdentity });
    this.key = key || hostKey(configDir);
    this.jobKey = '';
    this.lastActivityAt = Date.now();
    this.refs = 0;
    this.proc = null;
    this.port = 0;
    this.token = '';
    this.starting = null;
    this.idleTimer = null;
    this.stopped = false;
  }
  get pid() { return this.proc?.pid || null; }
  get url() { return `http://127.0.0.1:${this.port}`; }
  get running() { return !!this.proc && !this.starting; }

  ensure() {
    if (this.running) return Promise.resolve(this);
    this.starting ||= this._start().finally(() => { this.starting = null; });
    return this.starting;
  }
  async _start() {
    const port = await serve.freePort();
    if (this.stopped) return this; // 等端口期间被停掉：不再起进程
    const token = crypto.randomBytes(32).toString('hex');
    const cwd = this.cwd || this.configDir;
    fs.mkdirSync(cwd, { recursive: true });
    const spawnServe = this.spawnImpl || serve.spawnServe;
    const spawnedFrom = Date.now();
    const proc = spawnServe({ command: this.command, port, token, configDir: this.configDir, cwd, ...(this.settingsFile ? { settingsFile: this.settingsFile } : {}),
      env: serve.serveEnv(this.env || process.env, { configDirEnv: this.configDirEnv, configDir: this.configDir, keepHubIdentity: this.keepHubIdentity }) });
    let exited = false, spawnError = '';
    proc.once('error', error => { exited = true; spawnError = error?.message || String(error); });
    // 出生时间窗：spawn 前 1 秒到 spawn 返回后 2 秒，号码被复用的别的进程不会被认成它。
    const jobKey = proc.pid ? (this._qos()?.assign(`serve:${this.key}`, proc.pid,
      { minStartMs: spawnedFrom - 1000, maxStartMs: Date.now() + 2000, layer: 'serve' }) || '') : '';
    if (jobKey) this.jobKey = jobKey;
    proc.once('exit', () => {
      exited = true;
      // 根进程退出：结束这一代的盒子，收掉脱离父进程的 bun / MCP 子进程（stop/restart 已结束过则不再重复调）。
      if (jobKey && this.jobKey === jobKey) this._endJob(jobKey);
      if (this.proc !== proc) return;
      if (!this.stopped) logLifecycle('serve-exit-unexpected', this, { pid: proc.pid, uptimeSec: Math.round((Date.now() - spawnedFrom) / 1000) });
      this.proc = null;
      if (!this.stopped) this.emit('exit', new Error('CodeAgent serve 已退出'));
    });
    this.proc = proc; this.port = port; this.token = token;
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline && !exited) {
      const res = await serve.request(port, token, serve.HEALTH_PATH, { timeoutMs: 2000 });
      if (res.status && res.status < 500) { logLifecycle('serve-started', this); return this; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (this.proc === proc) this.proc = null;
    if (jobKey && this.jobKey === jobKey) await this._endJob(jobKey, JOB_END_WAIT_MS);
    if (!exited) await serve.killTree(proc.pid);
    throw new Error(spawnError ? `启动 CodeAgent serve 失败：${spawnError}` : 'CodeAgent serve 未能就绪');
  }
  _qos() { try { return (typeof this.jobQos === 'function' ? this.jobQos() : this.jobQos) || null; } catch { return null; } }
  // timeoutMs：关闭路径最多等这么久，超时照常走原来的进程树 + 端口结束兜底（盒子在后台继续收）。
  _endJob(key = this.jobKey, timeoutMs = 0) {
    if (!key) return Promise.resolve(null);
    if (this.jobKey === key) this.jobKey = '';
    const qos = this._qos();
    return qos ? Promise.resolve(qos.terminate(key, { timeoutMs })).catch(() => null) : Promise.resolve(null);
  }
  // 只记活动时间、不唤醒（刚答完一轮：2 分钟空闲从这时算起）。
  touchActivity() { this.lastActivityAt = Date.now(); }
  // 有新请求、读额度、有会话接入：记活动时间；低开销模式下正在节能调度的话立刻恢复全速（同步抬优先级）。
  noteActivity() {
    this.lastActivityAt = Date.now();
    if (this.jobKey) { try { this._qos()?.wake(this.jobKey); } catch { /* 唤醒失败不影响请求 */ } }
  }
  retain() {
    this.noteActivity();
    this.refs += 1;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
  release() {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs || this.stopped) return;
    clearTimeout(this.idleTimer);
    // 不留空闲期的（卡片成员专用 serve）当场收：同步标成已停、从登记里摘掉，紧接着的重启不会再借到这个旧进程
    // （旧进程按旧的叠加设置启动，例如讨论群只读时整类禁掉的命令行与编辑；复核 d6be230b3 P0-2）。
    if (this.idleCloseMs <= 0) { this.stop('idle-close').catch(() => {}); return; }
    this.idleTimer = setTimeout(() => { if (!this.refs) this.stop('idle-close').catch(() => {}); }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }
  // 故障恢复时用：只结束自己这个进程树（按记录的 pid）和带本次随机 token 的进程；不按端口找占用者（端口可能被复用，第三轮审查）。
  async restart() {
    if (this.proc) logLifecycle('serve-stopped', this, { reason: 'restart' });
    const proc = this.proc, port = this.port, token = this.token;
    this.proc = null;
    await this._endJob(this.jobKey, JOB_END_WAIT_MS);
    if (proc) await serve.killTree(proc.pid);
    if (proc && token) await serve.killByToken(token).catch(() => []);
    return this.ensure();
  }
  async stop(reason = 'stop') {
    if (!this.stopped && this.proc) logLifecycle('serve-stopped', this, { reason });
    this.stopped = true;
    clearTimeout(this.idleTimer);
    if (hosts.get(this.key) === this) hosts.delete(this.key);
    const proc = this.proc, port = this.port, token = this.token;
    this.proc = null;
    await this._endJob(this.jobKey, JOB_END_WAIT_MS);
    if (!proc) return;
    await serve.killTree(proc.pid);
    // 外层 cmd 已断开时进程树可能落空：按本次启动的随机 token 精确补一刀，不碰别的实例的 serve。
    if (token) await serve.killByToken(token).catch(() => []);
  }
  stopSync() {
    if (!this.stopped && this.proc) logLifecycle('serve-stopped', this, { reason: 'hub-exit' });
    this.stopped = true;
    clearTimeout(this.idleTimer);
    const proc = this.proc, port = this.port, token = this.token;
    this.proc = null;
    // 盒子尽力结束（异步，Hub 退出时内核关句柄同样会结束），同步结束照旧兜底。
    void this._endJob();
    // 退出路径不能等：进程树同步结束，后台按 token 再查一次收尾（不按端口找占用者）。
    if (proc) serve.killServeSync(proc.pid, port, token ? { token, byToken: () => false } : {});
    if (proc && token) serve.killByTokenInBackground(token);
  }
}

const hosts = new Map();
const hostKey = configDir => path.resolve(String(configDir || '')).toLowerCase();

function acquireHost(options) {
  const key = hostKey(options.configDir);
  let host = hosts.get(key);
  if (!host || host.stopped) { host = new ServeHost({ ...options, key }); hosts.set(key, host); }
  host.retain();
  return host;
}
// 卡片成员专用 serve（每成员一个，core/member-card-serve.js）：按会话登记，不和共享 serve 混用；最后一个使用者放手即关（不留空闲期）。
function acquireMemberHost(sid, options) {
  const key = 'member:' + String(sid);
  let host = hosts.get(key);
  // 叠加设置变了（讨论群里放开可写、改回只读）：旧进程是按旧设置启动的，不能复用，停掉换新的（复核 d6be230b3 P0-2）。
  if (host && !host.stopped && options.settingsKey !== undefined && (host.settingsKey || '') !== options.settingsKey) { host.stop('settings-changed').catch(() => {}); host = null; }
  if (!host || host.stopped) { host = new ServeHost({ idleCloseMs: 0, ...options, key }); hosts.set(key, host); }
  host.retain();
  return host;
}

// 这个账号此刻已经在跑、可直接借用的共享 serve（读额度用）；没有或还在启动返回 null。
function runningHost(configDir) {
  const host = hosts.get(hostKey(configDir));
  if (!(host && !host.stopped && host.running)) return null;
  host.noteActivity();
  return host;
}
// 所有共享 serve 的进程号：关会话补杀进程树时放进保护名单，同账号其他会话还在用的 serve 绝不误杀。
function livePids() {
  return [...hosts.values()].map(host => Number(host.pid)).filter(pid => pid > 0);
}

// 低开销模式 EcoQoS 判断用的只读元数据。
function listHosts() {
  return [...hosts.values()].map(host => ({ key: host.key, configDir: host.configDir, pid: host.pid, jobKey: host.jobKey,
    refs: host.refs, running: host.running, stopped: host.stopped, lastActivityAt: host.lastActivityAt, host }));
}

function shutdownHosts() {
  const running = [...hosts.values()];
  hosts.clear();
  for (const host of running) host.stopSync();
  return running.length;
}

module.exports = { ServeHost, acquireHost, acquireMemberHost, runningHost, livePids, listHosts, hostKey, shutdownHosts, setLifecycleLog, IDLE_CLOSE_MS };
