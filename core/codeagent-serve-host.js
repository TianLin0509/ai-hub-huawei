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
// 正在结束中的进程（C4，2026-12-10）：stop()/restart()/启动失败时先把 proc 摘下、再异步结束；
// 结束完成前一直登记在这里，Hub 退出时 shutdownHosts 一并同步结束，异步结束被进程退出打断也不会漏掉。
const pendingKills = new Set();
// 按 token 补刀没确认结束的（查询失败或结束后还活着，m18 审查 P1-2）：Hub 退出时 shutdownHosts 再同步收一次，确认没了才撤登记。
const leftTokens = new Set();
async function endProcess(proc, port, token, endJob, { recorded = token } = {}) {
  // 外层 cmd 已退（proc 为 null）也登记：脱离父进程的 serve 还得按 token 收（复审 P1-2）。
  const entry = proc || token ? { pid: proc ? proc.pid : 0, port, token } : null;
  if (entry) pendingKills.add(entry);
  try {
    await endJob();
    if (proc) await serve.killTree(proc.pid);
    // 外层 cmd 已断开时进程树可能落空：按本次启动的随机 token 精确补一刀，不碰别的实例的 serve。
    // strict（2026-12-12 m14）：按 token 查询失败（机器忙、PowerShell 超时）时不撤登记，留给 Hub 退出和下次启动清扫；
    // 原来非严格模式查询失败也返回空表、照样撤登记，serve 留下来后就再没有机制能收它（同临时 serve 的写法）。
    let swept = !token;
    if (token) { try { await serve.killByToken(token, { strict: true }); swept = true; } catch { swept = false; } }
    if (token) { if (swept) leftTokens.delete(token); else leftTokens.add(token); }
    // 确认结束了：撤掉启动登记（C4）。
    if (recorded && swept) { try { require('./codeagent-serve-registry').forget(recorded); } catch { /* 下次启动再清 */ } }
  } finally { if (entry) pendingKills.delete(entry); }
}
const JOB_END_WAIT_MS = 3000;
const CARD_SYNC_MS = 60_000;

class ServeHost extends EventEmitter {
  // key：登记名（共享 serve 按账号配置目录；卡片成员专用 serve 按会话，core/member-card-serve.js）。
  // settingsFile / keepHubIdentity：卡片成员专用 serve 的叠加设置与身份变量（core/codeagent-serve.js）。
  constructor({ command, configDir, configDirEnv, cwd, env, spawnImpl, idleCloseMs = IDLE_CLOSE_MS, readyTimeoutMs = READY_TIMEOUT_MS, jobQos = defaultJobQos,
    key = '', settingsFile = '', settingsKey = '', keepHubIdentity = false, settingsOptional = false,
    disabledMcp = [], mcpFlagSupport = null, beforeStart = null, cardHome = false, dataDir = '', startBlocker = '' }) {
    super();
    this.setMaxListeners(0);
    // cardHome：精简 / 标准卡片共享后台用独立配置目录（会话记录单独放，core/codeagent-card-home.js）；dataDir 定它放在哪。
    // runConfigDir：这一代后台实际用的配置目录（独立目录没启用或没建成时就是账号配置目录）。
    this.cardHome = cardHome === true;
    this.dataDir = dataDir || '';
    this.runConfigDir = configDir;
    // settingsOptional：共享 serve 的 PowerPoint 拦截设置（core/powerpoint-guard.js）是加固项，
    // 这一版 serve 带 --settings 起不来时去掉它重起一次，不让卡片整体退回终端；成员 serve 的设置是守卫本身，不去掉。
    Object.assign(this, { command, configDir, configDirEnv, cwd, env, spawnImpl, idleCloseMs, readyTimeoutMs, jobQos, settingsFile, settingsKey, keepHubIdentity, settingsOptional });
    this.settingsWanted = settingsFile; // 去掉设置重起后仍按原请求比对，免得每次取用都停掉重起
    // startBlocker：必须带的叠加设置没准备成（上传拦截设置写不进去，core/serve-guard-settings.js）：不起进程，按启动失败报出，
    // 会话照「serve 起不来」改走终端（终端有 upload-guard hook）并记冷却，不在没有拦截的情况下起后台。
    this.startBlocker = String(startBlocker || '');
    // 按用户 MCP 档位与资源页开关要禁用的 MCP（任务 D）：空表时启动命令与原来逐字一致。
    // 资源页关掉的 MCP（任务 D）：空表时启动命令与原来逐字一致。mcpFlagSupport：判定这台 serve 认不认禁用参数（单测替身用）。
    this.disabledMcp = require('./codeagent-market-mcp').serveDisabledMcp(disabledMcp);
    this.mcpFlagSupport = mcpFlagSupport;
    this.mcpFlagBroken = false; // 带禁用参数起不来、去掉后起来了：这个 serve 之后都不带
    this.mcpFlagUsed = false;
    // beforeStart：真正拉起进程前的异步准备（工具按需网关建镜像用户目录，core/codeagent-lazy-mcp.js），返回 { env } 换掉启动环境。
    // 每个主机只准备一次（换代重启沿用）；准备失败照原环境起（与改动前一样，只记一行原因）。
    this.beforeStart = typeof beforeStart === 'function' ? beforeStart : null;
    this.prepared = false;
    this.prepareIssue = '';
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
    this.starting ||= this._start().catch(error => {
      if (!(this.settingsOptional && this.settingsFile) || this.stopped) throw error;
      logLifecycle('serve-settings-dropped', this, { error: String(error && error.message || error).slice(0, 120) });
      this.settingsFile = '';
      // 去掉设置也起不来：不是设置的问题，恢复原设置，下次照旧带上。
      return this._start().catch(again => { this.settingsFile = this.settingsWanted; throw again; });
    }).finally(() => { this.starting = null; });
    return this.starting;
  }
  // 带禁用 MCP 参数、serve 进程起来就退出（不认参数是这个表现）：去掉参数重起一次（同 F2 去掉设置的兜底），
  // 不让卡片会话因此退回终端、进冷却。就绪超时（进程没退）不是参数的问题，直接报错，不多等一轮。
  // 去掉也起不来：恢复，下次照旧带上。去掉后起来了才记一行。
  async _start() {
    try { return await this._startOnce(); }
    catch (error) {
      if (!this.mcpFlagUsed || this.stopped || !error.serveExited) throw error;
      this.mcpFlagBroken = true;
      let started;
      try { started = await this._startOnce(); } catch (again) { this.mcpFlagBroken = false; throw again; }
      logLifecycle('serve-mcp-flag-dropped', this, { error: String(error && error.message || error).slice(0, 120) });
      return started;
    }
  }
  async _mcpOffList() {
    if (!this.disabledMcp.length || this.mcpFlagBroken) return [];
    const supported = typeof this.mcpFlagSupport === 'function' ? this.mcpFlagSupport : serve.serveDisabledMcpSupported;
    try { return (await supported(this.command)) ? this.disabledMcp : []; } catch { return []; }
  }
  async _startOnce() {
    if (this.startBlocker) throw Object.assign(new Error(this.startBlocker), { serveBlocked: true });
    this.mcpFlagUsed = false;
    const disabledMcp = await this._mcpOffList();
    if (this.stopped) return this;
    if (this.beforeStart && !this.prepared) {
      try { const extra = await this.beforeStart(this); if (extra && extra.env) this.env = extra.env; }
      catch (error) { this.prepareIssue = String(error && error.message || error).slice(0, 200); logLifecycle('serve-prepare-failed', this, { error: this.prepareIssue.slice(0, 120) }); }
      this.prepared = true;
      if (this.stopped) return this;
    }
    this.mcpFlagUsed = disabledMcp.length > 0;
    const port = await serve.freePort();
    if (this.stopped) return this; // 等端口期间被停掉：不再起进程
    const token = crypto.randomBytes(32).toString('hex');
    const cwd = this.cwd || this.configDir;
    fs.mkdirSync(cwd, { recursive: true });
    const spawnServe = this.spawnImpl || serve.spawnServe;
    // 后台换代时旧实例已不存在，不把旧会话编号交给新进程。
    if (this.personalShared) this.retirement = new (require('./codeagent-serve-retirement').SessionRetirement)();
    const runDir = this._runConfigDir();
    if (this.stopped) return this;
    this.runConfigDir = runDir;
    const spawnedFrom = Date.now();
    const proc = spawnServe({ command: this.command, port, token, configDir: runDir, cwd, ...(this.settingsFile ? { settingsFile: this.settingsFile } : {}),
      ...(disabledMcp.length ? { disabledMcp } : {}),
      env: serve.serveEnv(this.env || process.env, { configDirEnv: this.configDirEnv, configDir: runDir, keepHubIdentity: this.keepHubIdentity }) });
    let exited = false, spawnError = '';
    proc.once('error', error => { exited = true; spawnError = error?.message || String(error); });
    // 出生时间窗：spawn 前 1 秒到 spawn 返回后 2 秒，号码被复用的别的进程不会被认成它。
    const jobKey = proc.pid ? (this._qos()?.assign(`serve:${this.key}`, proc.pid,
      { minStartMs: spawnedFrom - 1000, maxStartMs: Date.now() + 2000, layer: 'serve' }) || '') : '';
    if (jobKey) this.jobKey = jobKey;
    proc.once('exit', () => {
      exited = true;
      if (this.proc === proc) this._stopCardSync();
      // 根进程退出：结束这一代的盒子，收掉脱离父进程的 bun / MCP 子进程（stop/restart 已结束过则不再重复调）。
      if (jobKey && this.jobKey === jobKey) this._endJob(jobKey);
      if (this.proc !== proc) return;
      if (!this.stopped) logLifecycle('serve-exit-unexpected', this, { pid: proc.pid, uptimeSec: Math.round((Date.now() - spawnedFrom) / 1000) });
      this.proc = null;
      if (!this.stopped) this.emit('exit', new Error('CodeAgent serve 已退出'));
    });
    this.proc = proc; this.port = port; this.token = token;
    // 登记到数据目录：Hub 被强行结束时，下次启动按 token 清掉它（C4）。
    if (proc.pid) { try { require('./codeagent-serve-registry').record(token, { pid: proc.pid, kind: 'host' }); } catch { /* 登记失败不影响 */ } }
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline && !exited) {
      const res = await serve.request(port, token, serve.HEALTH_PATH, { timeoutMs: 2000 });
      if (res.status && res.status < 500) { logLifecycle('serve-started', this); this._startCardSync(proc); return this; }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (this.proc === proc) this.proc = null;
    await endProcess(exited ? null : proc, port, token, () => (jobKey && this.jobKey === jobKey ? this._endJob(jobKey, JOB_END_WAIT_MS) : null));
    throw Object.assign(new Error(spawnError ? `启动 CodeAgent serve 失败：${spawnError}` : 'CodeAgent serve 未能就绪'), { serveExited: exited });
  }
  // 这一代后台用哪个配置目录：卡片共享后台按 core/codeagent-card-home.js 准备独立目录（每条命令省掉扫会话记录的约 2 秒）；
  // 没启用、没建成都回到账号配置目录（与改动前一样），只记一行原因。不自动归档旧记录（2026-12-15）。
  _runConfigDir() {
    if (!this.cardHome || !this.dataDir) return this.configDir;
    try {
      const prep = require('./codeagent-card-home').prepareCardConfigDir({ configDir: this.configDir, dataDir: this.dataDir });
      if (prep.issue) logLifecycle('serve-card-dir', this, { used: !!prep.dir, issue: String(prep.issue).slice(0, 80) });
      return prep.dir || this.configDir;
    } catch (error) {
      logLifecycle('serve-card-dir', this, { used: false, issue: String(error?.message || error).slice(0, 80) });
      return this.configDir;
    }
  }
  // 用着独立配置目录时，运行中每分钟核对一次链接（Hub 写设置是先写临时文件再改名，硬链接会断；复核 P1-4）：断了就重新链回，
  // 让在跑的后台读到新设置。登录文件分叉、关键文件链不上只记一行（这台后台继续用它已加载的登录，下一代后台按启动前的核对决定）。
  // 登录文件分叉当场记下「整个替换过」：之后真实目录再续期也抹不掉这个结论，下一代后台不再用独立目录（Gemini 第二轮 P1-3）。
  _startCardSync(proc) {
    this._stopCardSync();
    if (!this.cardHome || !this.runConfigDir || this.runConfigDir === this.configDir) return;
    const timer = setInterval(() => {
      if (this.proc !== proc || this.stopped) { this._stopCardSync(); return; }
      try {
        const cardHome = require('./codeagent-card-home');
        const r = cardHome.syncCardDir({ configDir: this.configDir, dir: this.runConfigDir });
        if (r.credNewerInCard) cardHome.markReplaced({ configDir: this.configDir, dataDir: this.dataDir });
        if (!r.ok) logLifecycle('serve-card-dir', this, { used: true, issue: String(r.issue).slice(0, 80) });
      } catch { /* 下一分钟再核对 */ }
    }, CARD_SYNC_MS);
    timer.unref?.();
    this.cardSyncTimer = timer;
  }
  _stopCardSync() { if (this.cardSyncTimer) { clearInterval(this.cardSyncTimer); this.cardSyncTimer = null; } }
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
    const proc = this.proc, port = this.port, token = this.token, jobKey = this.jobKey;
    this.proc = null;
    await endProcess(proc, port, token, () => this._endJob(jobKey, JOB_END_WAIT_MS));
    if (this.stopped) return this; // 重启途中 Hub 退出把它停了：不再起新的（复审 P2-2）
    return this.ensure();
  }
  async stop(reason = 'stop') {
    if (!this.stopped && this.proc) logLifecycle('serve-stopped', this, { reason });
    this.stopped = true;
    clearTimeout(this.idleTimer);
    this._stopCardSync();
    if (hosts.get(this.key) === this) hosts.delete(this.key);
    const proc = this.proc, port = this.port, token = this.token, jobKey = this.jobKey;
    this.proc = null;
    await endProcess(proc, port, token, () => this._endJob(jobKey, JOB_END_WAIT_MS));
  }
  stopSync() {
    if (!this.stopped && this.proc) logLifecycle('serve-stopped', this, { reason: 'hub-exit' });
    this.stopped = true;
    clearTimeout(this.idleTimer);
    const proc = this.proc, port = this.port, token = this.token;
    this.proc = null;
    // 盒子尽力结束（异步，Hub 退出时内核关句柄同样会结束），同步结束照旧兜底。
    void this._endJob();
    // 退出路径不能等：进程树同步结束（不按端口找占用者）；按 token 的收尾由 shutdownHosts 统一同步做一遍（脱离进程树的 serve 也收得到，C4 r3）。
    if (proc) serve.killServeSync(proc.pid, port, token ? { token, byToken: () => false } : {});
    return token;
  }
}

const hosts = new Map();
const hostKey = configDir => path.resolve(String(configDir || '')).toLowerCase();

// 共享 serve 的登记名：账号配置目录；带禁用 MCP 名单时再加名单摘要（任务 D）。名单不同的 serve 不混用：
// 名单变了，新会话起一个新 serve，旧会话继续用旧的，直到它空闲退出；名单为空时登记名与原来一致。
function sharedHostKey(configDir, disabledMcp) {
  const list = require('./codeagent-market-mcp').serveDisabledMcp(disabledMcp);
  return hostKey(configDir) + (list.length ? '|mcp-off:' + crypto.createHash('sha1').update(list.join(',')).digest('hex').slice(0, 12) : '');
}
let sharedGeneration = 0;
function acquireHost(options) {
  const key = sharedHostKey(options.configDir, options.disabledMcp);
  let host = hosts.get(key);
  // 叠加设置变了（PowerPoint 拦截开关、配对后多了上传拦截，core/serve-guard-settings.js）：空闲的旧 serve 停掉换新；
  // 还有会话在用：旧 serve 改名留给它们用完自然退出，新会话起新 serve（同 acquireMirrorHost；2026-12-17 起，
  // 原来沿用旧 serve，配对后新开的卡片会借到没有上传拦截的旧后台，审查 P0-2）。
  // 上次因上传拦截设置没写成而挡住启动的（startBlocker）：这次写成了就同样换新，不一直沿用挡住的那台。
  if (host && !host.stopped && ((options.settingsFile !== undefined && (host.settingsWanted || '') !== (options.settingsFile || ''))
    || (host.startBlocker || '') !== String(options.startBlocker || ''))) {
    if (!host.refs) { host.stop('settings-changed').catch(() => {}); host = null; }
    else {
      logLifecycle('serve-settings-stale', host, { want: options.settingsFile ? 'on' : 'off', retired: true });
      hosts.delete(key);
      host.key = key + '#retired-' + (++sharedGeneration);
      hosts.set(host.key, host);
      host = null;
    }
  }
  if (!host || host.stopped) { host = new ServeHost({ ...options, key }); hosts.set(key, host); }
  host.personalShared = true;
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

// 镜像用户目录的专用 serve（2026-12-11）：按「用途:账号」登记，同用途同账号的会话共用一个，和用户自己的共享 serve 分开。
// 例如 avatar = 分身（core/avatar-card-serve.js，镜像不带任何 MCP）。
// settingsKey 变了（叠加设置、镜像内容改了）：空闲的旧进程停掉按新设置起；还有会话在用：旧进程留给它们用完自然退出，
// 新会话起新进程（不打断在答的问题，改动对新会话立即生效）。
// prepare：只在要起新进程时调用（准备镜像用户目录），返回叠加到启动选项上的字段（env 等）；在用的进程绝不重建它的目录。
// prepare 返回 mirrorIssue = 镜像没建成的原因：主机照样登记并标上原因，由调用方决定改走终端还是共享 serve。
let mirrorGeneration = 0;
function acquireMirrorHost(prefix, options, prepare = null) {
  const key = String(prefix) + ':' + hostKey(options.configDir);
  let host = hosts.get(key);
  // 镜像目录上次没建成：没人在用就重来一次，不一直沿用失败的那份。
  if (host && !host.stopped && host.mirrorIssue && !host.refs) { host.stop('mirror-retry').catch(() => {}); host = null; }
  if (host && !host.stopped && (host.settingsKey || '') !== (options.settingsKey || '')) {
    if (!host.refs) { host.stop('settings-changed').catch(() => {}); host = null; }
    else {
      logLifecycle('serve-settings-stale', host, { want: String(prefix), retired: true });
      hosts.delete(key);
      host.key = key + '#retired-' + (++mirrorGeneration);
      hosts.set(host.key, host);
      host = null;
    }
  }
  if (!host || host.stopped) {
    const extra = typeof prepare === 'function' ? prepare() || {} : {};
    const { mirrorIssue = '', ...launch } = extra;
    host = new ServeHost({ ...options, ...launch, key });
    if (mirrorIssue) host.mirrorIssue = mirrorIssue;
    hosts.set(key, host);
  }
  host.retain();
  return host;
}

// 这个账号此刻已经在跑、可直接借用的共享 serve（读额度用）；没有或还在启动返回 null。
function runningHost(configDir) {
  const key = hostKey(configDir);
  const ok = h => !!(h && !h.stopped && h.running);
  // 带禁用 MCP 名单的共享 serve 登记名不同（sharedHostKey）：同账号的任何一个在跑的都能借来读额度。
  const host = ok(hosts.get(key)) ? hosts.get(key) : [...hosts.values()].find(h => !h.key.startsWith('member:') && ok(h) && hostKey(h.configDir) === key);
  if (!host) return null;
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
  // 每个 host 的 token 都收（启动壳已经退了、proc 为空的也要：干活的 serve 可能还在，C4 r3）。
  const tokens = running.map(host => host.token).filter(Boolean);
  for (const host of running) host.stopSync();
  // 已摘下、异步结束还没完成的（停止、重启、启动失败中）：同步结束，退出打断异步结束也不留后台。
  const pending = [...pendingKills];
  pendingKills.clear();
  for (const { pid, port, token } of pending) {
    // 只按记录的进程号结束；没有 token 时也不落回按端口找占用者（复审 P1-2）。
    if (pid > 0) { try { serve.killServeSync(pid, token ? port : 0, token ? { token, byToken: () => false } : {}); } catch { /* 逐个尽力 */ } }
    if (token) tokens.push(token);
  }
  // 停止时按 token 补刀没确认结束的
  for (const token of leftTokens) tokens.push(token);
  leftTokens.clear();
  // 进程树之外的（脱离启动壳的 serve）：一次 PowerShell 同步按 token 结束；确认没了的撤登记，还在的留给下次启动清扫。
  serve.finishTokensSync([...new Set(tokens)], serve.killByTokensSync, 'hosts');
  return running.length + pending.length;
}

module.exports = { ServeHost, acquireHost, sharedHostKey, acquireMemberHost, acquireMirrorHost, runningHost, livePids, listHosts, hostKey, shutdownHosts, setLifecycleLog, IDLE_CLOSE_MS, leftHostTokens: () => [...leftTokens] };
