'use strict';
// CodeAgent 工具按需网关（2026-12-13）。
// 为什么：共享后台按 ~/.cac.json 拉起用户登记的全部 MCP 进程。黄区 2616 实测，第二个会话全工具增量 747～767 MiB、
//   启动 10.8～14.1 核秒（scale 实验），而多数会话一次 MCP 都不调。
// 做法：精简、标准两档的共享后台改用镜像用户目录（core/codeagent-lazy-mcp.js），镜像里的 .cac.json 把每个 stdio MCP
//   改成 type:http 指向本网关，名字不变，工具名也就不变。网关按缓存回答 initialize、tools/list 这类清单请求；
//   有 tools/call 等真调用时才拉起那一个进程。同账号、同配置的会话共用一个进程，闲置 IDLE_MS 后自动结束，下次调用再起。
// 真机依据（绿区 CodeAgent 1.2615.02.05，R-1213-1414-8a1a / R-1213-1421-0ef9）：
//   - 认 type:http 与 type:sse；客户端协议 2025-11-25，声明 roots、elicitation，会先 GET 一次事件流。
//   - roots/list 回答的是 serve 工作目录（file:// 直接拼路径）；stdio 子进程 cwd = serve 工作目录。
//   - stdio 子进程环境 = serve 环境 + CodeAgent 自己补的一组（X-AUTH-TOKEN、CODEAGENT3_*、证书、OTEL_* 等）。
//     这组网关从外面算不出来，由「环境回报」小脚本取得：它登记在同一份镜像里，由 CodeAgent 自己拉起，
//     把收到的真实环境报给网关后退出。没收到回报时，按 serve 环境推算（少 CodeAgent 自补的那组）。
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');

const IDLE_MS = 10 * 60_000;
// 闲置多久收进程（2026-12-13 第二版）：只为填清单缓存起的（还没被真调用过）20 秒就收；
// 真调用过的按启动耗时定：启动越慢留得越久，重起不划算（启动耗时 × 300，夹在 2～15 分钟之间）。
const LIST_ONLY_IDLE_MS = 20_000;
const MIN_IDLE_MS = 2 * 60_000, MAX_IDLE_MS = 15 * 60_000;
const WARM_DAYS = 3, WARM_MIN_CALLS = 2;
const FILL_SLOTS = 3;
const LIST_REFRESH_MS = 24 * 3600_000;
const FAIL_COOLDOWN_MS = [20_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];
const START_TIMEOUT_MS = 60_000;
const INTERNAL_TIMEOUT_MS = 30_000;
// 转发给工具的请求最长等多久（338 合车审查 P1-3）：工具进程活着却一直不回时，给明确报错、通知工具取消、清掉在途计数（不再挡住闲置回收）。
// 默认 30 分钟，给合法的长任务留足余量；AI_HUB_MCP_CALL_TIMEOUT_MIN 可调，0 = 不限。
function callTimeoutMs(env = process.env) {
  const raw = String(env.AI_HUB_MCP_CALL_TIMEOUT_MIN ?? '').trim();
  const min = raw === '' ? 30 : Number(raw);
  return Number.isFinite(min) && min > 0 ? Math.round(min * 60_000) : 0;
}
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const STDERR_TAIL_BYTES = 2048;
const CACHE_VERSION = 1;
const CACHE_MAX_BYTES = 8 * 1024 * 1024;
const RELAY_NAME = 'hub-mcp-env';
// 清单类请求 → 需要服务端声明的能力。
const LIST_CAP = Object.freeze({ 'tools/list': 'tools', 'prompts/list': 'prompts', 'resources/list': 'resources', 'resources/templates/list': 'resources' });
// 服务端的「清单变了」通知 → 要重取的清单。
const CHANGED = Object.freeze({
  'notifications/tools/list_changed': ['tools/list'],
  'notifications/prompts/list_changed': ['prompts/list'],
  'notifications/resources/list_changed': ['resources/list', 'resources/templates/list'],
});
const LIST_NOTICE = Object.freeze({ 'tools/list': 'notifications/tools/list_changed', 'prompts/list': 'notifications/prompts/list_changed', 'resources/list': 'notifications/resources/list_changed' });

const sha = (text, n = 24) => crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, n);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });

// ---------------------------------------------------------------- 环境变量与命令行
// Windows 环境变量名不分大小写。
function envKey(env, name) {
  if (Object.prototype.hasOwnProperty.call(env, name)) return name;
  const upper = String(name).toUpperCase();
  return Object.keys(env).find(k => k.toUpperCase() === upper);
}
function envGet(env, name) { const k = envKey(env, name); return k === undefined ? undefined : env[k]; }
function envSet(env, name, value) { const k = envKey(env, name); if (k !== undefined && k !== name) delete env[k]; env[name] = value; }

// 登记里的 ${VAR} 与 ${VAR:-默认值}（和 Claude Code 的 .mcp.json 写法一致）；没有的变量原样保留。
function expandVars(value, env) {
  if (typeof value !== 'string' || !value.includes('${')) return value;
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (whole, name, dflt) => {
    const v = envGet(env, name);
    if (v !== undefined && v !== '') return String(v);
    return dflt !== undefined ? dflt : whole;
  });
}

const isFile = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
// 按 PATH 与 PATHEXT 找命令（CodeAgent 能直接写 npx、uvx 这类 .cmd 包装）；找不到就原样交给系统报错。
function resolveCommand(command, env, { platform = process.platform, exists = isFile } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd || platform !== 'win32') return cmd;
  const exts = path.extname(cmd) ? [''] : String(envGet(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  if (/[\\/]/.test(cmd) || path.isAbsolute(cmd)) {
    for (const ext of exts) if (exists(cmd + ext)) return cmd + ext;
    return cmd;
  }
  for (const dir of String(envGet(env, 'PATH') || '').split(';').map(d => d.trim().replace(/^"|"$/g, '')).filter(Boolean)) {
    for (const ext of exts) { const file = path.join(dir, cmd + ext); if (exists(file)) return file; }
  }
  return cmd;
}

// .cmd / .bat 只能经 cmd.exe 运行；参数转义照 cross-spawn（MIT）的做法：先按 CreateProcess 规则加引号，再给 cmd 元字符加 ^。
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;
function escapeCmdArgument(arg, doubleEscape) {
  let s = String(arg);
  s = s.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  s = s.replace(/(?=(\\+?)?)\1$/, '$1$1');
  s = `"${s}"`;
  s = s.replace(CMD_META, '^$1');
  if (doubleEscape) s = s.replace(CMD_META, '^$1');
  return s;
}
function spawnPlan(file, args, { platform = process.platform, comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe' } = {}) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(file);
    const line = [path.normalize(file).replace(CMD_META, '^$1'), ...args.map(a => escapeCmdArgument(a, doubleEscape))].join(' ');
    return { file: comspec, args: ['/d', '/s', '/c', `"${line}"`], verbatim: true };
  }
  return { file, args, verbatim: false };
}

// ---------------------------------------------------------------- 回给客户端：先不定格式，有中途消息再改成事件流
class Reply {
  constructor(res) {
    this.res = res; this.mode = ''; this.headers = {}; this.done = false; this.aborts = [];
    res.on('close', () => { if (!this.done) { this.done = true; for (const fn of this.aborts) { try { fn(); } catch { /* 尽力 */ } } } });
  }
  setHeader(k, v) { this.headers[k] = v; }
  onAbort(fn) { this.aborts.push(fn); }
  event(message) {
    if (this.done || this.res.noStream) return false;
    if (!this.mode) { this.mode = 'sse'; this.res.writeHead(200, { ...this.headers, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' }); }
    if (this.mode !== 'sse') return false;
    this.res.write(`event: message\ndata: ${JSON.stringify(message)}\n\n`);
    return true;
  }
  finish(message) {
    if (this.done) return;
    this.done = true;
    if (this.mode === 'sse') { this.res.end(`event: message\ndata: ${JSON.stringify(message)}\n\n`); return; }
    const body = JSON.stringify(message);
    this.res.writeHead(200, { ...this.headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    this.res.end(body);
  }
}

// ---------------------------------------------------------------- 一个真实的 MCP 进程
class Upstream {
  constructor(gateway, entry) {
    this.gw = gateway; this.entry = entry;
    this.proc = null; this.ready = false; this.startPromise = null; this.queued = null; this.closed = false; this.initResult = null;
    this.waitingReqs = new Map(); this.cancelledIds = new Map();
    this.nextId = 1; this.pending = new Map(); this.progress = new Map(); this.inflight = 0;
    this.idleTimer = null; this.lastUsedAt = 0; this.stderrTail = ''; this.generation = 0;
    this.startMs = 0; this.called = false; this.waiting = 0;
    this.coolUntil = 0; this.failStreak = 0; this.lastError = '';
  }
  get pid() { return this.proc?.pid || 0; }

  // fill：只为填清单缓存而起（第一次连上、还没有缓存）。这类同时最多 FILL_SLOTS 个，免得十几个工具一齐冷启动把 CPU、内存顶满。
  // 真调用（tools/call 等）与预热不排队：正在排队的实例遇到真调用就地提前起，排队那一份到点后直接用已起好的（复核二 P2-5）。
  get starting() { return this.startPromise || this.queued; }
  _launch() {
    if (this.ready && this.proc) return Promise.resolve(this.initResult);
    if (!this.startPromise) this.startPromise = this._start().finally(() => { this.startPromise = null; });
    return this.startPromise;
  }
  ensure({ fill = false } = {}) {
    if (this.ready && this.proc) return Promise.resolve(this.initResult);
    if (this.startPromise || !fill) return this._launch();
    if (!this.queued) this.queued = this.gw._withFillSlot(() => this._launch()).finally(() => { this.queued = null; });
    return this.queued;
  }

  async _start() {
    const now = this.gw.now();
    // 会话已关（浏览器类隔离实例）或 Hub 正在退出：排队等到的也不再起（复核二 P1-3）。
    if (this.closed || this.gw.closed) throw new Error(`MCP「${this.entry.name}」所在的会话已结束`);
    // 失败记忆（2026-12-13 黄区：4 个坏掉的工具每个新会话都被重起一次、白耗 1～2 核秒并拖慢就绪）：冷却期内直接回上次的原因，不再起进程。
    if (now < this.coolUntil) { this.gw.stats.failFast += 1; throw new Error(`${this.lastError}（${Math.ceil((this.coolUntil - now) / 1000)} 秒内不再重试）`); }
    const { entry } = this;
    const env = this.gw.envFor(entry);
    this.envVersion = this.gw.envVersion(entry.acctKey);
    // 记下这次用的是不是环境回报：没等到回报就起的（第一次填缓存时常见），回报到了以后空闲时换新（envRefreshed）。
    this.envFromRelay = this.gw.envSnapshots.has(entry.acctKey);
    this.refreshWhenIdle = false;
    const command = expandVars(entry.config.command, env);
    const args = (Array.isArray(entry.config.args) ? entry.config.args : []).map(a => expandVars(String(a), env));
    const file = resolveCommand(command, env, { platform: this.gw.platform });
    const plan = spawnPlan(file, args, { platform: this.gw.platform });
    const generation = ++this.generation;
    this.stderrTail = '';
    let proc;
    // 拉起前后各记一次墙上时钟（不用可替换的 now）：进程真实的出生时间一定落在这个范围里。
    // 回收时凭它认出进程号是否已换了主人，后台也凭「进程号 + 出生时间」找根进程留下的子进程（复核八）。
    const from = Date.now();
    try {
      proc = this.gw.spawn(plan.file, plan.args, { cwd: entry.cwd || undefined, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], windowsVerbatimArguments: plan.verbatim });
    } catch (error) { throw this._failed(`MCP「${entry.name}」启动失败：${error.message}`); }
    this.gw.births.set(proc, { from, to: Date.now() });
    this.proc = proc;
    this.gw._log('mcp-start', { name: entry.name, pid: proc.pid || 0 });
    this.gw.stats.starts += 1;
    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, '').trim();
        buf = buf.slice(i + 1);
        if (!line || line[0] !== '{') continue;
        let msg; try { msg = JSON.parse(line); } catch { continue; }
        if (this.proc === proc) this._onMessage(msg);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', chunk => { this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_BYTES); });
    proc.stdin.on('error', () => { /* 进程已退出：由 exit 统一收尾 */ });
    proc.once('error', error => { this.stderrTail = (this.stderrTail + '\n' + error.message).slice(-STDERR_TAIL_BYTES); this._onExit(proc, generation); });
    proc.once('exit', () => this._onExit(proc, generation));
    const clientInit = entry.clientInit || {};
    const started = this.gw.now();
    let init;
    try {
      init = await this._call('initialize', {
        protocolVersion: clientInit.protocolVersion || '2025-06-18',
        capabilities: isObj(clientInit.capabilities) ? clientInit.capabilities : {},
        clientInfo: isObj(clientInit.clientInfo) ? clientInit.clientInfo : { name: 'codeagent', version: '0' },
      }, START_TIMEOUT_MS);
    } catch (error) {
      this.stop('init-failed');
      throw this._failed(`MCP「${entry.name}」没完成握手：${error.message}${this.stderrTail ? '；' + this.stderrTail.trim().slice(-300) : ''}`);
    }
    if (init.error) { this.stop('init-error'); throw this._failed(`MCP「${entry.name}」握手被拒：${init.error.message || ''}`); }
    this._send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (entry.logLevel) this._call('logging/setLevel', { level: entry.logLevel }, INTERNAL_TIMEOUT_MS).catch(() => {});
    this.initResult = isObj(init.result) ? init.result : {};
    this.ready = true;
    this.lastUsedAt = this.gw.now();
    this.startMs = this.gw.now() - started;
    this.called = false;
    this.failStreak = 0; this.coolUntil = 0; this.lastError = '';
    this.gw._log('mcp-ready', { name: entry.name, pid: proc.pid || 0, ms: this.startMs });
    this.gw._onUpstreamReady(this);
    this._armIdle();
    return this.initResult;
  }

  // 起不来：记下原因并进入冷却，连续失败冷却加长（20 秒、2 分钟、5 分钟、10 分钟）；起来过一次就清零。
  _failed(message) {
    // 这次是用旧环境起的、期间环境回报已更新：不算失败，下次直接用新环境起（复核三 P2-4）。
    if (this.envVersion !== this.gw.envVersion(this.entry.acctKey)) { this.coolUntil = 0; return new Error(message); }
    this.failStreak += 1;
    const cool = FAIL_COOLDOWN_MS[Math.min(this.failStreak, FAIL_COOLDOWN_MS.length) - 1];
    this.coolUntil = this.gw.now() + cool; this.lastError = message;
    this.gw._log('mcp-start-failed', { name: this.entry.name, streak: this.failStreak, coolSec: Math.round(cool / 1000) });
    return new Error(message);
  }

  _send(message) {
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false;
    try { proc.stdin.write(JSON.stringify(message) + '\n'); return true; } catch { return false; }
  }

  // 网关自己发的请求（握手、刷新清单）。
  _call(method, params, timeoutMs = INTERNAL_TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时`)); }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { internal: true, resolve: msg => { clearTimeout(timer); resolve(msg); }, reject: error => { clearTimeout(timer); reject(error); } });
      if (!this._send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })) { this.pending.delete(id); clearTimeout(timer); reject(new Error('进程没在运行')); }
    });
  }

  // 转发客户端请求：换成本进程内唯一的编号（不同会话的编号会撞），进度令牌同理；回包时换回客户端的编号。
  forward(message, reply, sid) {
    if (reply.done) return Promise.resolve(rpcError(message.id, -32800, '请求已取消'));
    if (!LIST_CAP[message.method]) this.called = true;
    const id = this.nextId++;
    let params = message.params;
    const meta = isObj(params) && isObj(params._meta) ? params._meta : null;
    if (meta && meta.progressToken !== undefined) {
      const token = 'p' + id;
      this.progress.set(token, { reply, token: meta.progressToken });
      params = { ...params, _meta: { ...meta, progressToken: token } };
    }
    this.inflight += 1;
    clearTimeout(this.idleTimer); this.idleTimer = null;
    return new Promise(resolve => {
      let callTimer = null;
      const finish = (msg, cancelled = false) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(callTimer);
        if (cancelled) { this.cancelledIds.set(id, this.gw.now()); this.refreshWhenIdle = true; }
        this.gw._dropServerRequests(this, id);
        for (const [k, v] of this.progress) if (v.reply === reply) this.progress.delete(k);
        this.inflight = Math.max(0, this.inflight - 1);
        this.lastUsedAt = this.gw.now();
        this._armIdle();
        const out = { ...msg, id: message.id };
        delete out.method;
        resolve(out);
      };
      this.pending.set(id, { reply, sid, clientId: message.id, resolve: finish, reject: error => finish(rpcError(message.id, -32000, error.message)),
        cancel: () => finish(rpcError(message.id, -32800, '请求已取消'), true) });
      reply.onAbort(() => {
        if (!this.pending.has(id)) return;
        this._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: '客户端已断开' } });
        finish(rpcError(message.id, -32800, '请求已取消'), true);
      });
      const limit = this.gw.callTimeoutMs;
      if (limit > 0) {
        callTimer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          const min = Math.max(1, Math.round(limit / 60_000));
          this._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: '调用超时' } });
          this.gw._log('mcp-call-timeout', { name: this.entry.name, method: String(message.method || '').slice(0, 40), min });
          finish(rpcError(message.id, -32001, `MCP「${this.entry.name}」这次调用超过 ${min} 分钟没有返回，已取消；可以重试，或在资源页关掉这个工具`), true);
        }, limit);
        callTimer.unref?.();
      }
      if (!this._send({ ...message, id, ...(params === undefined ? {} : { params }) })) finish(rpcError(message.id, -32000, `MCP「${this.entry.name}」没在运行`));
    });
  }

  cancelClient(sid, clientId, reason) {
    const waiting = this.waitingReqs.get(`${sid}\u0000${clientId}`);
    if (waiting) waiting.cancel();
    for (const [id, p] of this.pending) {
      if (!p.internal && p.sid === sid && p.clientId === clientId) {
        this._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, ...(reason ? { reason } : {}) } });
        p.cancel?.();
      }
    }
  }

  // stdio 消息里没有「这是哪个请求引出的」，只在恰好一个调用在等时才能确定归属。
  _solePending() {
    // 有被取消、还没确认结束的调用：工具这时发来的提问可能是它的，归属说不清，一律不转（复核二 P1-2）。
    // 取消记录不按时间过期：工具可能无视取消接着跑，只有它回了终态或进程结束才算完（复核三 P1-1）。
    if (this.cancelledIds.size) return null;
    let hit = null;
    for (const p of this.pending.values()) {
      if (p.internal || !p.reply || p.reply.done) continue;
      if (hit) return null;
      hit = p;
    }
    return hit;
  }

  _onMessage(msg) {
    if (msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (p) p.resolve(msg);
      else this.cancelledIds.delete(msg.id); // 被取消的调用迟到的回包：工具已结束它
      return;
    }
    if (msg.id !== undefined && msg.id !== null) { this._onServerRequest(msg); return; }
    const method = msg.method;
    if (method === 'notifications/progress') {
      const hit = this.progress.get(String(msg.params?.progressToken));
      if (hit) hit.reply.event({ ...msg, params: { ...msg.params, progressToken: hit.token } });
      return;
    }
    if (CHANGED[method]) { this.gw._refreshLists(this, CHANGED[method]); return; }
    if (this.entry.isolate && method === 'notifications/resources/updated') { this.gw._broadcast(this.entry.key, msg, this.sid); return; }
    if (method === 'notifications/message') { const only = this._solePending(); if (only) only.reply.event(msg); return; }
    if (method === 'notifications/resources/updated') this.gw._broadcast(this.entry.key, msg);
  }

  // 服务端发给客户端的请求：roots/list 按 CodeAgent 的回答方式本地答（serve 工作目录）；
  // 提问（elicitation）转给正在等这个进程回包的那个会话，没有就回「拒绝」；其余回「不支持」。
  _onServerRequest(msg) {
    const reply = value => this._send({ jsonrpc: '2.0', id: msg.id, result: value });
    if (msg.method === 'roots/list') { reply({ roots: this.entry.cwd ? [{ uri: 'file://' + this.entry.cwd }] : [] }); return; }
    if (msg.method === 'ping') { reply({}); return; }
    if (msg.method === 'elicitation/create') {
      const only = this._solePending();
      if (only) {
        const gwId = 'e' + crypto.randomBytes(6).toString('hex');
        this.gw.serverRequests.set(gwId, { upstream: this, id: msg.id, sid: only.sid, generation: this.generation, callId: [...this.pending.entries()].find(([, v]) => v === only)?.[0] });
        if (only.reply.event({ ...msg, id: gwId })) return;
        this.gw.serverRequests.delete(gwId);
      }
      reply({ action: 'decline' });
      return;
    }
    this._send(rpcError(msg.id, -32601, 'Method not found'));
  }

  // 这一个进程现在的闲置时长（见 LIST_ONLY_IDLE_MS 的说明）；网关显式给了 idleMs（测试、环境变量）就一律按它。
  idleWindow() {
    if (this.gw.idleFixed) return this.gw.idleMs;
    if (!this.called) return Math.min(this.gw.idleMs, LIST_ONLY_IDLE_MS);
    return Math.max(MIN_IDLE_MS, Math.min(MAX_IDLE_MS, (this.startMs || 2000) * 300));
  }

  _armIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    if (!this.proc || this.inflight > 0 || this.waiting > 0) return;
    if (this.refreshWhenIdle) { this.stop('env-refresh'); return; }
    if (!(this.gw.idleMs > 0)) return;
    this.idleTimer = setTimeout(() => { if (this.inflight === 0) this.stop('idle'); }, this.idleWindow());
    this.idleTimer.unref?.();
  }

  _onExit(proc, generation) {
    if (this.proc !== proc || generation !== this.generation) return;
    const wasReady = this.ready;
    this.proc = null; this.ready = false;
    clearTimeout(this.idleTimer); this.idleTimer = null;
    const why = this.stopping ? `MCP「${this.entry.name}」已结束` : `MCP「${this.entry.name}」意外退出${this.stderrTail ? '：' + this.stderrTail.trim().slice(-300) : ''}`;
    for (const p of [...this.pending.values()]) {
      if (p.internal) p.reject(new Error(why)); else p.reject(new Error(why));
    }
    this.pending.clear(); this.progress.clear(); this.inflight = 0; this.cancelledIds.clear();
    this.gw._dropServerRequests(this);
    this.gw._log(this.stopping ? 'mcp-stopped' : 'mcp-exit', { name: this.entry.name, reason: this.stopping || 'exit' });
    this.stopping = '';
  }

  stop(reason = 'stop') {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null; this.ready = false; this.stopping = '';
    clearTimeout(this.idleTimer); this.idleTimer = null;
    if (reason === 'idle') this.gw.stats.idleStops += 1;
    const why = `MCP「${this.entry.name}」已结束（${reason}）`;
    for (const p of [...this.pending.values()]) { try { p.reject(new Error(why)); } catch { /* 尽力 */ } }
    this.pending.clear(); this.progress.clear(); this.inflight = 0; this.cancelledIds.clear();
    this.gw._dropServerRequests(this);
    // 摘下后单独跟踪：之后马上重起也不会把它弄丢；不认输入结束的，1.5 秒后按它自己的进程号强制回收（放过 Office）。
    const exited = () => proc.exitCode !== null || proc.signalCode !== null;
    if (!exited()) {
      this.gw.retiring.add(proc);
      proc.once('exit', () => this.gw.retiring.delete(proc));
      const timer = setTimeout(() => { if (!exited()) this.gw.killTree(proc.pid, { birth: this.gw.births.get(proc), proc }); }, 1500);
      timer.unref?.();
    }
    try { proc.stdin.end(); } catch { /* 已关 */ }
    this.gw._log('mcp-stopped', { name: this.entry.name, reason });
  }
}

// ---------------------------------------------------------------- 网关
class McpGateway {
  constructor({ dataDir = '', idleMs = null, spawn = childProcess.spawn, killTree = null, killTreeSync = null, now = Date.now, platform = process.platform, log = null, callTimeoutMs: callLimit = null } = {}) {
    this.callTimeoutMs = callLimit === null ? callTimeoutMs() : Math.max(0, Number(callLimit) || 0);
    this.dataDir = dataDir;
    const envIdle = Number(process.env.AI_HUB_MCP_GATEWAY_IDLE_MS);
    this.idleMs = idleMs != null ? idleMs : (envIdle > 0 ? envIdle : IDLE_MS);
    this.idleFixed = idleMs != null || envIdle > 0;
    this.spawn = spawn; this.now = now; this.platform = platform; this.logFn = log;
    this.killTree = killTree || ((pid, opts) => { defaultKillTree(pid, opts).catch(() => {}); });
    this.killTreeSync = killTreeSync || defaultKillTreeSync;
    this.secret = crypto.randomBytes(18).toString('hex');
    this.server = null; this.port = 0; this.starting = null; this.closed = false;
    this.entries = new Map(); this.upstreams = new Map(); this.sessions = new Map();
    this.serverRequests = new Map(); this.envSnapshots = new Map();
    this.cache = null; this.cacheTimer = null;
    this.stats = { starts: 0, idleStops: 0, cacheHits: 0, forwarded: 0, relays: 0, warms: 0, refreshes: 0, failFast: 0 };
    this.retiring = new Set(); this.closedSids = new Set();
    this.births = new WeakMap(); // 工具进程 → 出生时间范围 { from, to }
    this.fillSlots = FILL_SLOTS; this.fillBusy = 0; this.fillWaiters = [];
  }
  get listening() { return !!this.port && !this.closed; }
  get base() { return `http://127.0.0.1:${this.port}/g/${this.secret}`; }
  _log(event, extra) { const fn = this.logFn || logSink; if (fn) { try { fn(event, extra); } catch { /* 留痕失败不影响 */ } } }

  start() {
    if (this.listening) return Promise.resolve(this);
    if (this.closed) return Promise.reject(new Error('网关已关闭'));
    if (!this.starting) {
      this.starting = new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => { this._handle(req, res).catch(error => { try { res.writeHead(500); res.end(String(error?.message || error)); } catch { /* 已回过 */ } }); });
        server.keepAliveTimeout = 65_000;
        server.requestTimeout = 0; // 工具调用可能很久；事件流长连
        server.on('error', error => { if (!this.port) reject(error); });
        server.listen(0, '127.0.0.1', () => { this.server = server; this.port = server.address().port; server.unref?.(); resolve(this); });
      }).finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  // 登记一个用户 MCP：同账号、同工作目录、同配置的登记共用一个键（也就共用一个进程和一份缓存）。
  // config：.cac.json 里的原样登记（type 缺省或 stdio）；baseEnv：没收到环境回报时用的推算环境；realHome：真实用户目录。
  register({ name, config, cwd = '', acct = '', baseEnv = {}, realHome = '' }) {
    const cfg = { command: String(config.command || ''), args: Array.isArray(config.args) ? config.args.map(String) : [], env: isObj(config.env) ? config.env : {} };
    const key = sha(JSON.stringify([String(acct).toLowerCase(), String(cwd).toLowerCase(), cfg.command, cfg.args, Object.entries(cfg.env).sort()]));
    const acctKey = sha(String(acct).toLowerCase(), 16);
    let entry = this.entries.get(key);
    if (!entry) {
      // 上次缓存过工具清单的，连清单一起看（有连接、登录这类操作就每会话一份）。
      const cachedRec = this._loadCache().get(key);
      entry = { key, acctKey, name: String(name), config: cfg, cwd, baseEnv: { ...baseEnv }, realHome, clientInit: null, logLevel: '',
        isolate: statefulServer(name, cfg) || cachedRec?.isolate === true || statefulTools(cachedRec?.lists?.['tools/list']?.tools) };
      this.entries.set(key, entry);
    }
    else { entry.baseEnv = { ...baseEnv }; if (realHome) entry.realHome = realHome; }
    return { key, url: `${this.base}/s/${key}` };
  }

  // 环境回报的登记项：CodeAgent 拉起它（因而带着 CodeAgent 给 MCP 子进程的完整环境），它把环境报给网关后退出。
  relayEntry(acct, { execPath = process.execPath } = {}) {
    const script = this._relayScript();
    if (!script) return null;
    const acctKey = sha(String(acct).toLowerCase(), 16);
    return { type: 'stdio', command: execPath, args: [script, `${this.base}/env/${acctKey}`], env: { ELECTRON_RUN_AS_NODE: '1' } };
  }
  _relayScript() {
    if (!this.dataDir) return '';
    const dir = path.join(this.dataDir, 'runtime', 'codeagent-mcp-gateway');
    const file = path.join(dir, 'env-relay.cjs');
    try {
      fs.mkdirSync(dir, { recursive: true });
      let same = false; try { same = fs.readFileSync(file, 'utf8') === RELAY_SOURCE; } catch { /* 还没有 */ }
      if (!same) { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, RELAY_SOURCE, 'utf8'); fs.renameSync(tmp, file); }
      return file;
    } catch { return ''; }
  }

  // 启动真实进程用的环境：优先用环境回报（换回真实用户目录），否则用推算环境；再叠加登记里的 env（展开 ${VAR}）。
  envFor(entry) {
    const snap = this.envSnapshots.get(entry.acctKey);
    const env = snap ? { ...snap.env } : { ...entry.baseEnv };
    if (snap && entry.realHome) { envSet(env, 'USERPROFILE', entry.realHome); if (envKey(env, 'HOME') !== undefined) envSet(env, 'HOME', entry.realHome); }
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[k];
    for (const [k, v] of Object.entries(entry.config.env || {})) env[k] = expandVars(String(v), env);
    return env;
  }

  // ------------------------------------------------------------ 缓存（只存清单与握手结果，不存调用结果）
  _cacheFile() { return this.dataDir ? path.join(this.dataDir, 'runtime', 'codeagent-mcp-gateway', 'cache.json') : ''; }
  _loadCache() {
    if (this.cache) return this.cache;
    this.cache = new Map();
    const file = this._cacheFile();
    if (!file) return this.cache;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (data && data.v === CACHE_VERSION && isObj(data.entries)) for (const [k, v] of Object.entries(data.entries)) if (isObj(v)) this.cache.set(k, v);
    } catch { /* 没有或读不懂：当空缓存 */ }
    return this.cache;
  }
  _saveCacheSoon() {
    if (!this._cacheFile() || this.cacheTimer) return;
    this.cacheTimer = setTimeout(() => { this.cacheTimer = null; this._saveCache(); }, 300);
    this.cacheTimer.unref?.();
  }
  _saveCache() {
    const file = this._cacheFile();
    if (!file || !this.cache) return;
    let rows = [...this.cache.entries()].sort((a, b) => (b[1].savedAt || 0) - (a[1].savedAt || 0));
    let text = JSON.stringify({ v: CACHE_VERSION, entries: Object.fromEntries(rows) });
    while (text.length > CACHE_MAX_BYTES && rows.length > 1) { rows = rows.slice(0, Math.ceil(rows.length / 2)); text = JSON.stringify({ v: CACHE_VERSION, entries: Object.fromEntries(rows) }); }
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); require('./atomic-write').writeFileAtomic(fs, file, text); } catch { /* 写不了缓存不影响使用 */ }
  }
  _cached(entry) { return this._loadCache().get(entry.key) || null; }
  _storeInit(entry, init) {
    const c = { ...(this._cached(entry) || { lists: {} }) };
    c.init = { protocolVersion: init.protocolVersion, capabilities: isObj(init.capabilities) ? init.capabilities : {}, serverInfo: isObj(init.serverInfo) ? init.serverInfo : {}, ...(typeof init.instructions === 'string' ? { instructions: init.instructions } : {}) };
    // 新握手没再声明的能力：对应清单作废，不再按旧清单回。
    c.lists = Object.fromEntries(Object.entries(isObj(c.lists) ? c.lists : {}).filter(([m]) => !LIST_CAP[m] || c.init.capabilities[LIST_CAP[m]]));
    c.savedAt = this.now();
    this._loadCache().set(entry.key, c);
    this._saveCacheSoon();
  }
  _storeList(entry, method, result) {
    const c = { ...(this._cached(entry) || {}), lists: { ...((this._cached(entry) || {}).lists || {}) } };
    const before = c.lists[method] ? JSON.stringify(c.lists[method]) : '';
    c.lists[method] = result; c.savedAt = this.now(); c.listedAt = this.now();
    c.listedBy = { ...(isObj(c.listedBy) ? c.listedBy : {}), [method]: this.now() };
    this._loadCache().set(entry.key, c);
    this._saveCacheSoon();
    if (method === 'tools/list') this._noteTools(entry, result?.tools);
    return before !== JSON.stringify(result);
  }
  // 工具清单的每一页都看一眼是否按连接记状态（复核十五 P1-1：分页时连接类工具可能在后面几页）。认出后之后的会话各起一份，
  // 填清单时起的共用进程照常闲置回收；结论记进缓存，重开 Hub 也不漏判。
  _noteTools(entry, tools) {
    if (entry.isolate || !statefulTools(tools)) return;
    entry.isolate = true;
    this._loadCache().set(entry.key, { ...(this._cached(entry) || { lists: {} }), isolate: true });
    this._saveCacheSoon();
    this._log('mcp-isolated', { name: entry.name });
  }
  // 后台填清单只缓存第一页；后面几页也取一遍，只为认出连接类工具（最多 20 页，认出就停）。
  async _scanToolPages(up, first) {
    this._noteTools(up.entry, first?.tools);
    let cursor = first?.nextCursor;
    for (let pages = 0; cursor && pages < 20 && !up.entry.isolate && up.proc; pages += 1) {
      const msg = await up._call('tools/list', { cursor }, INTERNAL_TIMEOUT_MS).catch(() => null);
      if (!msg || !isObj(msg.result)) return;
      this._noteTools(up.entry, msg.result.tools);
      cursor = msg.result.nextCursor;
    }
  }

  // 清单超过 LIST_REFRESH_MS 没被真进程刷新过：新会话连上时在后台按「填清单」起一次（同样限并发、20 秒闲置即收），
  // 有变化就更新缓存并通知在线会话（list_changed）。工具原地升级后新增的工具这样也能被看到。
  _stale(entry, method = 'tools/list') {
    const c = this._cached(entry);
    // 看工具清单自己的成功时间（复核三 P2-5：握手成功、清单没取到不算刷新过）。
    const at = Number(c?.listedBy?.[method]) || (c?.listedBy ? 0 : Number(c?.listedAt) || Number(c?.savedAt) || 0);
    return !!c && this.now() - at >= LIST_REFRESH_MS;
  }
  _refreshIfStale(entry) {
    const caps = this._cached(entry)?.init?.capabilities;
    const kinds = Object.keys(LIST_CAP).filter(m => (isObj(caps) ? caps[LIST_CAP[m]] : m === 'tools/list') && this._cached(entry)?.lists?.[m]);
    if (entry.isolate || !kinds.some(m => this._stale(entry, m))) return;
    const up = this._upstream(entry);
    if (up.proc || up.starting) return;
    this.stats.refreshes += 1;
    up.ensure({ fill: true }).catch(() => { /* 刷新失败：照旧用缓存 */ });
  }

  // 提问映射跟着原调用走：调用结束、取消或进程退出时清掉（复核二 P1-2）。
  envVersion(acctKey) { return this.envSnapshots.get(acctKey)?.version || 0; }

  _dropServerRequests(upstream, callId) {
    for (const [k, v] of this.serverRequests) if (v.upstream === upstream && (callId === undefined || v.callId === callId)) this.serverRequests.delete(k);
  }

  async _withFillSlot(fn) {
    while (this.fillBusy >= this.fillSlots && !this.closed) await new Promise(r => this.fillWaiters.push(r));
    this.fillBusy += 1;
    try { return await fn(); }
    finally { this.fillBusy -= 1; const next = this.fillWaiters.shift(); if (next) next(); }
  }

  // 常用工具预热：近 WARM_DAYS 天里被真调用过至少 WARM_MIN_CALLS 次的，新会话一连上就在后台起好（第一次调用不用等冷启动）；
  // 平时不用的照样不起。浏览器类按会话各起一份、开销大，不预热。
  _noteCall(entry) {
    const c = { ...(this._cached(entry) || { lists: {} }) };
    const now = this.now();
    // 只记最近两次成功调用的时刻（复核二 P2-6：预热口径是「近 3 天里调用过 2 次」）。
    c.recentCalls = [...(Array.isArray(c.recentCalls) ? c.recentCalls : []), now].slice(-2); c.savedAt = c.savedAt || now;
    this._loadCache().set(entry.key, c);
    this._saveCacheSoon();
  }
  _warmIfHot(entry) {
    if (entry.isolate) return;
    const c = this._cached(entry);
    const recent = Array.isArray(c?.recentCalls) ? c.recentCalls.filter(t => this.now() - Number(t) <= WARM_DAYS * 86_400_000) : [];
    if (recent.length < WARM_MIN_CALLS) return;
    const up = this._upstream(entry);
    if (up.proc || up.starting) return;
    this.stats.warms += 1;
    up.ensure().then(() => { up.called = true; up._armIdle(); }).catch(() => { /* 预热失败：真调用时再起、再报原因 */ });
  }

  // 带会话状态的工具（浏览器类）按 MCP 会话各起一份，别的同账号同配置共用一份。
  _upstreamKey(entry, sid) { return entry.isolate && sid ? `${entry.key}#${sid}` : entry.key; }
  _upstream(entry, sid = '') {
    const key = this._upstreamKey(entry, sid);
    let up = this.upstreams.get(key);
    if (!up) { up = new Upstream(this, entry); up.sid = entry.isolate ? sid : ''; this.upstreams.set(key, up); }
    return up;
  }

  // 真进程起来后：记下握手结果，后台重取它声明过的清单；清单和缓存不一样就更新缓存并通知在线会话。
  _onUpstreamReady(up) {
    this._storeInit(up.entry, up.initResult);
    const caps = isObj(up.initResult.capabilities) ? up.initResult.capabilities : {};
    const methods = Object.keys(LIST_CAP).filter(m => caps[LIST_CAP[m]]);
    this._refreshLists(up, methods);
  }
  _refreshLists(up, methods) {
    for (const method of methods) {
      up._call(method, {}, INTERNAL_TIMEOUT_MS).then(msg => {
        if (!msg || !isObj(msg.result)) return;
        if (method === 'tools/list') this._scanToolPages(up, msg.result).catch(() => { /* 只为识别，失败不影响 */ });
        if (up.entry.isolate && LIST_CAP[method] === 'resources') { if (LIST_NOTICE[method]) this._broadcast(up.entry.key, { jsonrpc: '2.0', method: LIST_NOTICE[method] }, up.sid); return; }
        if (this._storeList(up.entry, method, msg.result) && LIST_NOTICE[method]) this._broadcast(up.entry.key, { jsonrpc: '2.0', method: LIST_NOTICE[method] });
      }).catch(() => { /* 刷新失败：下次再说 */ });
    }
  }
  _broadcast(key, message, onlySid = '') {
    const data = `event: message\ndata: ${JSON.stringify(message)}\n\n`;
    for (const [sid, s] of this.sessions) {
      if (s.key !== key || (onlySid && sid !== onlySid)) continue;
      for (const res of s.streams) { try { res.write(data); } catch { /* 断开的流由 close 清掉 */ } }
    }
  }

  // ------------------------------------------------------------ HTTP
  async _handle(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const parts = url.pathname.split('/');
    if (parts[1] !== 'g' || !safeEqual(parts[2] || '', this.secret)) { res.writeHead(404); res.end(); return; }
    if (req.headers.origin) { res.writeHead(403); res.end(); return; }
    if (parts[3] === 'env' && req.method === 'POST') { await this._onRelay(parts[4] || '', req, res); return; }
    const entry = parts[3] === 's' ? this.entries.get(parts[4] || '') : null;
    if (!entry) { res.writeHead(404); res.end(); return; }
    const sid = String(req.headers['mcp-session-id'] || '');
    if (req.method === 'GET') { this._openStream(entry, sid, req, res); return; }
    if (req.method === 'DELETE') { this._closeSession(sid); res.writeHead(200); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let text;
    try { text = await readBody(req, MAX_BODY_BYTES); }
    catch (error) { res.writeHead(413); res.end(error.message); return; }
    let message;
    try { message = JSON.parse(text); }
    catch { const body = JSON.stringify(rpcError(null, -32700, 'Parse error')); res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(body); return; }
    if (sid && this.sessions.has(sid)) this.sessions.get(sid).at = this.now();
    if (Array.isArray(message)) {
      const out = [];
      for (const m of message) { const r = await this._one(entry, sid, m, null); if (r) out.push(r); }
      if (!out.length) { res.writeHead(202); res.end(); return; }
      const body = JSON.stringify(out); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(body); return;
    }
    if (!isObj(message)) { const body = JSON.stringify(rpcError(null, -32600, 'Invalid Request')); res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(body); return; }
    if (message.method === undefined || message.id === undefined || message.id === null) {
      await this._one(entry, sid, message, null);
      res.writeHead(202); res.end(); return;
    }
    const reply = new Reply(res);
    const out = await this._one(entry, sid, message, reply);
    if (out) reply.finish(out);
  }

  async _one(entry, sid, message, reply) {
    if (!isObj(message)) return rpcError(null, -32600, 'Invalid Request');
    // 客户端对服务端请求（提问）的回答。
    if (message.method === undefined) {
      const hit = this.serverRequests.get(String(message.id));
      if (hit && (!hit.sid || hit.sid === sid) && hit.generation === hit.upstream.generation) { this.serverRequests.delete(String(message.id)); hit.upstream._send({ ...message, id: hit.id }); }
      return null;
    }
    if (message.id === undefined || message.id === null) { this._onNotification(entry, sid, message); return null; }
    try { return await this._request(entry, sid, message, reply || new Reply(new NullResponse())); }
    catch (error) { return rpcError(message.id, -32000, String(error?.message || error)); }
  }

  _onNotification(entry, sid, message) {
    // 取消按实际承载这个请求的进程送（复核十五 P1-2）：运行中改成每会话一份后，原来共用进程上的在途调用照样能取消。
    // 每个进程只取消自己手上「同一会话、同一请求号」的那一个，不碰别的会话。
    if (message.method === 'notifications/cancelled') {
      for (const u of this.upstreams.values()) if (u.entry === entry) u.cancelClient(sid, message.params?.requestId, message.params?.reason);
      return;
    }
    const up = this.upstreams.get(this._upstreamKey(entry, sid));
    if (message.method === 'notifications/roots/list_changed' && up?.ready) up._send(message);
  }

  async _request(entry, sid, message, reply) {
    const { method } = message;
    if (method === 'initialize') return this._initialize(entry, message, reply);
    if (method === 'ping') return rpcResult(message.id, {});
    if (method === 'logging/setLevel') {
      entry.logLevel = String(message.params?.level || '');
      const up = this.upstreams.get(this._upstreamKey(entry, sid));
      if (up?.ready) up._call('logging/setLevel', message.params, INTERNAL_TIMEOUT_MS).catch(() => {});
      return rpcResult(message.id, {});
    }
    const cursor = isObj(message.params) && message.params.cursor !== undefined;
    const sessionScoped = entry.isolate && (LIST_CAP[method] === 'resources' || (LIST_CAP[method] && this._stale(entry, method)));
    if (LIST_CAP[method] && !cursor && !sessionScoped) {
      const cached = this._cached(entry);
      if (cached?.lists?.[method]) { this.stats.cacheHits += 1; return rpcResult(message.id, cached.lists[method]); }
      // 握手时没声明这项能力：照 MCP 约定回「不支持」，不为它起进程。
      if (cached?.init && !(isObj(cached.init.capabilities) && cached.init.capabilities[LIST_CAP[method]])) return rpcError(message.id, -32601, 'Method not found');
    }
    const up = this._upstream(entry, sid);
    up.waiting += 1;
    let counted = true, pending;
    // 等进程起来这段时间也能取消：客户端发 notifications/cancelled 就当场回「已取消」，起好后也不再转发。
    const waitKey = `${sid}\u0000${message.id}`;
    let cancelWait;
    const cancelled = new Promise(r => { cancelWait = r; });
    up.waitingReqs.set(waitKey, { cancel: () => cancelWait(true) });
    try {
      const raced = await Promise.race([up.ensure({ fill: !!LIST_CAP[method] }).then(() => false), cancelled]);
      if (raced === true || reply.done || (sid && this.closedSids.has(sid))) return rpcError(message.id, -32800, '请求已取消');
      this.stats.forwarded += 1;
      pending = up.forward(message, reply, sid); // 同步记入在途，再放掉等待计数
      up.waiting -= 1; counted = false;
    } finally { up.waitingReqs.delete(waitKey); if (counted) { up.waiting -= 1; up._armIdle(); } }
    const out = await pending;
    if (method === 'tools/list' && isObj(out.result)) this._noteTools(entry, out.result.tools);
    if (LIST_CAP[method] && !cursor && isObj(out.result) && !(entry.isolate && LIST_CAP[method] === 'resources')) this._storeList(entry, method, out.result);
    if (method === 'tools/call' && isObj(out.result) && out.result.isError !== true) this._noteCall(entry);
    return out;
  }

  async _initialize(entry, message, reply) {
    const p = isObj(message.params) ? message.params : {};
    entry.clientInit = { protocolVersion: typeof p.protocolVersion === 'string' ? p.protocolVersion : '', capabilities: isObj(p.capabilities) ? p.capabilities : {}, clientInfo: isObj(p.clientInfo) ? p.clientInfo : {} };
    const sid = crypto.randomBytes(16).toString('hex');
    this.sessions.set(sid, { key: entry.key, streams: new Set(), at: this.now() });
    reply.setHeader('Mcp-Session-Id', sid);
    let init = this._cached(entry)?.init || null;
    if (!init) init = await this._upstream(entry, entry.isolate ? sid : '').ensure({ fill: true });
    else { this.stats.cacheHits += 1; this._warmIfHot(entry); this._refreshIfStale(entry); }
    // 协议版本：缓存里的比客户端这次要的新，就按客户端的回（真进程起来时也按客户端要的版本握手）。
    const want = entry.clientInit.protocolVersion;
    const version = init.protocolVersion && (!want || String(init.protocolVersion) <= want) ? init.protocolVersion : (want || init.protocolVersion || '2025-06-18');
    return rpcResult(message.id, { protocolVersion: version, capabilities: isObj(init.capabilities) ? init.capabilities : {}, serverInfo: isObj(init.serverInfo) && init.serverInfo.name ? init.serverInfo : { name: entry.name, version: '0' }, ...(typeof init.instructions === 'string' ? { instructions: init.instructions } : {}) });
  }

  _openStream(entry, sid, req, res) {
    let s = sid && this.sessions.get(sid);
    if (!s) { s = { key: entry.key, streams: new Set(), at: this.now() }; if (sid) this.sessions.set(sid, s); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': ok\n\n');
    s.streams.add(res);
    const drop = () => s.streams.delete(res);
    req.on('close', drop); res.on('close', drop);
  }
  _closeSession(sid) {
    const s = sid && this.sessions.get(sid);
    if (!s) return;
    this.sessions.delete(sid);
    for (const res of s.streams) { try { res.end(); } catch { /* 已断 */ } }
    this.closedSids.add(sid); if (this.closedSids.size > 2000) this.closedSids.delete(this.closedSids.values().next().value);
    for (const up of this.upstreams.values()) {
      for (const [k, w] of up.waitingReqs) if (k.startsWith(sid + '\u0000')) w.cancel();
      for (const [id, p] of [...up.pending]) {
        if (p.internal || p.sid !== sid) continue;
        up._send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: '会话已关闭' } });
        p.cancel?.();
      }
    }
    // 这个会话独占的（浏览器类）进程跟着收。
    for (const [key, up] of this.upstreams) if (up.sid === sid) { up.closed = true; up.stop('session-closed'); this.upstreams.delete(key); }
  }

  async _onRelay(acctKey, req, res) {
    let body = null;
    try { body = JSON.parse(await readBody(req, 1024 * 1024)); } catch { body = null; }
    const env = isObj(body?.env) ? body.env : null;
    if (!/^[a-f0-9]{16}$/.test(acctKey) || !env) { res.writeHead(400); res.end(); return; }
    const clean = {};
    for (const [k, v] of Object.entries(env)) if (typeof k === 'string' && k && typeof v === 'string') clean[k] = v;
    const before = this.envSnapshots.get(acctKey);
    this.envSnapshots.set(acctKey, { env: clean, at: this.now(), version: (before?.version || 0) + (before && JSON.stringify(before.env) === JSON.stringify(clean) ? 0 : 1) });
    // 第一次收到回报（或环境变了，比如令牌换新）：这个账号下没用回报环境起的进程，空闲时结束，下次调用按新环境起。
    const changed = !!before && JSON.stringify(before.env) !== JSON.stringify(clean);
    if (!before || changed) {
      for (const up of this.upstreams.values()) {
        if (up.entry.acctKey === acctKey && up.coolUntil) { up.coolUntil = 0; up.failStreak = 0; }
        if (up.entry.acctKey !== acctKey || !up.proc || (up.envFromRelay && !changed)) continue;
        up.refreshWhenIdle = true;
        if (up.inflight === 0 && up.ready) up._armIdle();
      }
    }
    this.stats.relays += 1;
    this._log('mcp-env-relay', { keys: Object.keys(clean).length });
    res.writeHead(204); res.end();
  }

  // 只读状态（诊断、测试）。
  status() {
    return {
      listening: this.listening, entries: this.entries.size, sessions: this.sessions.size, envRelays: this.envSnapshots.size,
      running: [...this.upstreams.values()].filter(u => u.proc).map(u => ({ name: u.entry.name, pid: u.pid, inflight: u.inflight, idleSec: Math.round((this.now() - u.lastUsedAt) / 1000) })),
      stats: { ...this.stats },
    };
  }

  // 某个账号登记的工具此刻怎么样（卡片里的 /mcp 用，2026-12-13）：运行中几份、是否每会话一份、工具个数、上次启动耗时、
  // 是否在冷却（起不来）及原因。只给本机界面看，不发给模型。
  toolStatus(acct) {
    const acctKey = sha(String(acct || '').toLowerCase(), 16);
    const now = this.now();
    const rows = [];
    for (const entry of this.entries.values()) {
      if (entry.acctKey !== acctKey || entry.name === RELAY_NAME) continue;
      const ups = [...this.upstreams.values()].filter(u => u.entry === entry);
      const cooling = ups.filter(u => now < u.coolUntil).sort((a, b) => b.coolUntil - a.coolUntil)[0] || null;
      const c = this._cached(entry);
      const tools = Array.isArray(c?.lists?.['tools/list']?.tools) ? c.lists['tools/list'].tools.length : null;
      rows.push({
        name: entry.name, isolate: !!entry.isolate, tools,
        running: ups.filter(u => u.proc && u.ready).length,
        starting: ups.some(u => (u.proc && !u.ready) || u.startPromise),
        startMs: Math.max(0, ...ups.map(u => Number(u.startMs) || 0)),
        coolSec: cooling ? Math.ceil((cooling.coolUntil - now) / 1000) : 0,
        error: cooling ? String(cooling.lastError || '') : '',
      });
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  }
  // 清掉某个工具的失败记忆（/mcp retry 名字）：下次调用立即重试，不等冷却。返回清了几份。
  retryTool(acct, name) {
    const acctKey = sha(String(acct || '').toLowerCase(), 16);
    let n = 0;
    for (const up of this.upstreams.values()) {
      if (up.entry.acctKey !== acctKey || up.entry.name !== name || !(up.coolUntil > 0)) continue;
      up.coolUntil = 0; up.failStreak = 0; n += 1;
    }
    return n;
  }

  stopIdleNow() { for (const up of this.upstreams.values()) if (up.proc && up.inflight === 0) up.stop('idle'); }

  shutdownSync() {
    this.closed = true;
    if (this.cacheTimer) { clearTimeout(this.cacheTimer); this.cacheTimer = null; this._saveCache(); }
    // 整批只现取一张进程表，各进程共用（默认收尾函数才用得上；测试替身照旧逐个调用）。
    const procs = [...[...this.upstreams.values()].map(up => { up.stopping = 'hub-exit'; return up.proc; }), ...this.retiring].filter(proc => proc && proc.pid);
    let rows, rowsAt = 0;
    if (procs.length && this.killTreeSync === defaultKillTreeSync && process.platform === 'win32') {
      try { rows = require('./office-safe-kill').snapshotSync({ fresh: true }); rowsAt = Date.now(); } catch { rows = null; }
    }
    // 表只在 0.5 秒内有效：前一个结束得快就共用，慢了下一个自己现取。出生时间一并带上（复核八）。
    for (const proc of procs) {
      const birth = this.births.get(proc);
      try { rows === undefined ? this.killTreeSync(proc.pid, { birth, proc }) : defaultKillTreeSync(proc.pid, { rows, rowsAt, birth, proc }); } catch { /* 尽力 */ }
    }
    this.retiring.clear();
    // 排队等名额的：叫醒，让它们看到网关已关、不再起进程（复核二 P1-3）。
    for (const wake of this.fillWaiters.splice(0)) { try { wake(); } catch { /* 尽力 */ } }
    for (const s of this.sessions.values()) for (const res of s.streams) { try { res.end(); } catch { /* 已断 */ } }
    try { this.server?.close(); } catch { /* 已关 */ }
    return this.upstreams.size;
  }
}

class NullResponse { constructor() { this.noStream = true; } on() {} writeHead() {} write() {} end() {} }

// 带会话状态、不宜多会话共用一个进程的工具：2616 原生是每会话一份，这类保持每会话一份；其余（检索、读文档、查平台）共用。
// 每会话一份的也只在这个会话真调用时才起，多占的内存有限；共用错了却可能串台，所以宁可多认（2026-12-13 自审补）。
// - 浏览器自动化：各会话各开各的页面、登录态；
// - 远程终端与连接类（ssh、telnet、串口、终端复用、远程桌面）：先连上再执行，共用时一个会话的命令可能发到另一个会话连的机器上；
// - 数据库客户端：连接和「当前库」常按连接保存。
const STATEFUL = /playwright|puppeteer|selenium|browser|chrome|devtools|webdriver/i;
// 按词认（不在词中间误中，如 deserialize）：名字、命令、参数切成词后，有词以这些开头就算。
const STATEFUL_WORDS = /^(?:ssh|sftp|scp|telnet|serial|tmux|terminal|rdp|vnc|winrm|mysql|mariadb|postgres|psql|redis|mongo|mssql|sqlserver|oracle|sqlite|clickhouse)/;
const statefulText = text => STATEFUL.test(text) || String(text).toLowerCase().split(/[^a-z0-9]+/).some(w => w && STATEFUL_WORDS.test(w));
function statefulServer(name, cfg) {
  return statefulText(String(name || '')) || statefulText(String(cfg?.command || '')) || (Array.isArray(cfg?.args) && cfg.args.some(a => statefulText(String(a))));
}
// 名字、命令认不出时看工具清单：有连接、登录、开会话、切当前库这类操作的，说明它按连接记状态，同样每会话一份。
const STATEFUL_TOOL = /(?:^|_)(?:connect|disconnect|reconnect|login|logout|logon|signin|sign_in|open_session|close_session|new_session|start_session|end_session|create_session|attach|detach|set_context|use_database|use_db|select_database|select_db|switch_database|switch_db|switch_host|set_host|set_server)(?:_|$)/;
function statefulTools(tools) {
  return Array.isArray(tools) && tools.some(t => STATEFUL_TOOL.test(String(t && t.name || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-.\s/]+/g, '_').toLowerCase()));
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => { size += chunk.length; if (size > max) { reject(new Error('请求体太大')); req.destroy(); return; } chunks.push(chunk); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
// 根进程的身份（复核八）。birth 是拉起时记下的出生时间范围 { from, to }（真实出生时间一定落在中间）。
// - 进程表里同号进程的出生时间落在范围外：原进程早已结束、进程号换了主人，reused，一概不动；
// - 否则以表里的出生时间为准（精确）；表里没有它才用 from（它的子进程都出生在 from 之后，后台顺着父进程号找孩子不会漏）。
const BIRTH_SLACK_MS = 1000; // 同 office-safe-kill：出生时间比对的容差
function rootIdentity(pid, rows, birth) {
  const from = Number(birth && birth.from) || 0, to = Number(birth && birth.to) || from;
  const row = rows ? rows.find(r => Number(r.pid) === Number(pid)) || null : null;
  const born = row ? Number(row.birth) || 0 : 0;
  if (born && from && (born < from - BIRTH_SLACK_MS || born > to + BIRTH_SLACK_MS)) return { reused: true, row: null, birth: 0 };
  return { reused: false, row, birth: born || from };
}
// 保守回收（只结束了根进程）之后的后台复查：带着根的「进程号 + 出生时间」交给后台（复核八）。
// 根已结束：顺着父进程号找它留下的子进程（出生不早于它）；进程号已被别的进程复用（出生时间对不上）：不顺着找、也不结束；
// 根若还活着且身份一致（比如上面的 taskkill 超时没结束掉），后台一并结束（live）。出生时间未知才退回旧的按进程号复查。
function followUpRoot(o, pid, birth) {
  if (!o) return;
  try {
    if (birth > 0 && typeof o.followUpInBackground === 'function') o.followUpInBackground({ seeds: [{ pid: Number(pid), birth, live: true }] });
    else o.killTreeSparingOfficeInBackground(pid);
  } catch { /* 尽力 */ }
}
// 工具进程对象已退出：Node 的退出回调里先记下退出码、再关进程句柄。句柄还开着时 Windows 不会把这个进程号给别人，
// 退出以后就可能被复用了——这时再按进程号结束，可能打到别的程序（复核九）。
const procExited = proc => !!proc && ((proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null);
// 只结束根进程（复核九）：手里有进程对象就按句柄结束——句柄认的是这个进程本身，进程号被复用也打不到别人，已退出则什么都不做；
// 没有进程对象但知道出生时间：不按进程号直接结束，交给后台核对身份后再结束；两样都没有（旧调用方）才按进程号。
function endRootOnly(pid, proc, birth, taskkill) {
  if (proc && typeof proc.kill === 'function') { try { proc.kill('SIGKILL'); } catch { /* 已退出或拒绝 */ } return undefined; }
  if (birth > 0) return undefined;
  return taskkill(['/F', '/PID', String(pid)]);
}

// 平时（闲置回收、换新、会话关闭）异步结束一个 MCP 进程树。
// proc：网关手里的工具进程对象；birth：拉起时记的出生时间范围。网关总是两样都带（复核十）：
// 这时不取进程表、不按进程号结束任何进程——当场按句柄结束根进程（与计时器确认它还活着在同一拍里，中间不让出事件循环，
// 句柄一定还开着，打不到复用了进程号的别人），后代连同 Office 判断全交后台按「进程号 + 出生时间」逐个核对后再结束。
// 异步里任何「先确认、再按进程号动手」都隔着事件循环，确认完到动手之间句柄可能已关、进程号可能已归别人，所以整条路都不按进程号。
// 两样不全的旧调用方走下面原来的三态判断（复核三 P1-3），与同步版一致。
async function defaultKillTree(pid, { office = () => require('./office-safe-kill'), exec = childProcess.execFile, platform = process.platform, birth = null, proc = null } = {}) {
  if (!pid) return;
  if (platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } return; }
  const born = Number(birth && birth.from) || 0;
  if (proc && typeof proc.kill === 'function' && born > 0) {
    let off = null;
    try { off = office(); } catch { off = null; }
    endRootOnly(pid, proc, born, () => undefined);
    followUpRoot(off, pid, born);
    return;
  }
  const run = args => new Promise(resolve => { try { exec('taskkill', args, { windowsHide: true, timeout: 5000 }, () => resolve()); } catch { resolve(); } });
  let o = null, rows = null;
  // 现取一张（maxAge 0），不复用别处 2 秒内取的旧表：旧表里可能还没有刚打开的 PowerPoint（复核四 P1）；根进程不在表里同样判断不了。
  try { o = office(); rows = typeof o.snapshot === 'function' ? await o.snapshot({ fresh: true }) : null; } catch { rows = null; }
  // 等进程表的这段时间里工具可能自己退了、进程号又被别的程序用上：出生时间对不上就不动它（复核八）。
  const root = rootIdentity(pid, rows, birth);
  if (root.reused) return;
  if (!root.row) rows = null;
  if (!rows) { await endRootOnly(pid, proc, root.birth, run); followUpRoot(o, pid, root.birth); return; }
  let spared = null;
  let at = Date.now();
  // 保护函数逐个结束前会按 0.5 秒时效要表核对身份：超过时效就现取，不拿同一张旧表自我核对（复核六）。
  const take = async opts => {
    const max = opts && opts.maxAge !== undefined ? opts.maxAge : 2000;
    if (Date.now() - at > max) { const r = await o.snapshot({ fresh: true }).catch(() => null); if (!r) throw new Error('进程表取不到'); rows = r; at = Date.now(); }
    return rows;
  };
  try { spared = await o.killTreeSparingOffice(pid, { snapshot: take }); } catch { spared = undefined; }
  if (spared === true) return;
  // 判断不了（undefined）：先只结束根进程，再带身份交后台；没结束干净（false）：直接带身份交后台。同步版同样顺序（复核八）。
  if (spared === false || spared === undefined) { if (spared === undefined) await endRootOnly(pid, proc, root.birth, run); followUpRoot(o, pid, root.birth); return; }
  // 整树按进程号结束前：确认它没在等进程表、做判断的这段时间里自己退出（退出后进程号可能已归别人），退了就只交后台按身份收它留下的子进程（复核九）。
  if (procExited(proc)) { followUpRoot(o, pid, root.birth); return; }
  await run(['/T', '/F', '/PID', String(pid)]);
}

// Hub 退出时同步结束一个 MCP 进程树：工具打开的 PowerPoint／Excel 连同用户的稿子放过（core/office-safe-kill.js），
// 树里没有 Office 才整树 taskkill /T；放过 Office 没结束干净就交后台再试。
const VERIFY_MS = 500; // 同 office-safe-kill.VERIFY_MAX_AGE_MS：逐个结束时进程表的时效
// rows：调用方刚现取的整机进程表（Hub 退出时整批共用一张，复核五 P2：逐个同步枚举会拖慢退出）。
function defaultKillTreeSync(pid, { office = () => require('./office-safe-kill'), exec = childProcess.execFileSync, platform = process.platform, rows: given = undefined, rowsAt = 0, birth = null, proc = null } = {}) {
  if (!pid) return;
  if (platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } return; }
  const taskkill = args => { try { exec('taskkill', args, { windowsHide: true, timeout: 3000, stdio: 'ignore' }); } catch { /* 已退出或超时 */ } };
  let o = null, rows = null;
  // 共用的表超过 0.5 秒就不用（退出时前面的进程可能结束了好几秒，这期间后面的工具可能刚打开 PowerPoint，复核六）。
  const fresh = () => { try { return typeof o.snapshotSync === 'function' ? o.snapshotSync({ fresh: true }) : null; } catch { return null; } };
  let at = Date.now();
  try { o = office(); rows = given !== undefined && Date.now() - Number(rowsAt || 0) <= VERIFY_MS ? given : fresh(); } catch { rows = null; }
  const root = rootIdentity(pid, rows, birth);
  if (root.reused) return; // 进程号已换了主人（复核八）
  if (!root.row) rows = null;
  // 取不到进程表 = 不知道树里有没有 Office：只结束根进程（不带 /T），后代带着根的身份交给后台复查、放过 Office（复核二 P1-4、复核八）。
  if (!rows) {
    endRootOnly(pid, proc, root.birth, taskkill);
    followUpRoot(o, pid, root.birth);
    return;
  }
  let spared = null;
  // 保护函数自己抛错也当「判断不了」：只结束根进程、后代交后台（复核三 P1-3）。
  const take = opts => {
    const max = opts && opts.maxAge !== undefined ? opts.maxAge : 2000;
    if (Date.now() - at > max) { const r = fresh(); if (!r) throw new Error('进程表取不到'); rows = r; at = Date.now(); }
    return rows;
  };
  try { spared = o.killTreeSparingOfficeSync(pid, { snapshot: take }); } catch { spared = undefined; }
  if (spared === true) return;
  if (spared === false || spared === undefined) {
    if (spared === undefined) endRootOnly(pid, proc, root.birth, taskkill);
    followUpRoot(o, pid, root.birth);
    return;
  }
  if (procExited(proc)) { followUpRoot(o, pid, root.birth); return; } // 同异步版（复核九）
  taskkill(['/T', '/F', '/PID', String(pid)]);
}

// 环境回报小脚本（写到数据目录 runtime 下，由 CodeAgent 以 MCP 方式拉起）：把收到的环境 POST 给网关，
// 之后作为一个没有工具的 MCP 常驻，直到 CodeAgent 关掉它的输入（会话或后台结束）。
// 不能答完就退：绿区 2615 实测（R-1213-1446-7b83）CodeAgent 会立刻重连，95 秒里重起了 227 次。
// 只往 127.0.0.1 的网关地址发；网关地址不通也照常应答，不影响会话。
const RELAY_SOURCE = `'use strict';
const http = require('http');
const url = new URL(process.argv[2] || 'http://127.0.0.1:1/');
const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;
const body = JSON.stringify({ env });
if (url.hostname === '127.0.0.1') {
  const req = http.request({ host: '127.0.0.1', port: url.port, path: url.pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, res => res.resume());
  req.on('error', () => {});
  req.end(body);
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null || !m.method) continue;
    let result = {};
    if (m.method === 'initialize') result = { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hub-mcp-env', version: '1' } };
    else if (m.method === 'tools/list') result = { tools: [] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  }
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));
`;

// 网关留痕去处（main.js 设成 logs/session-suspend.log，与共享后台起停同一份）：工具起停、起不来、冷却、环境回报都记一行，
// 只有工具名、进程号、耗时与计数，不记参数和环境内容。构造时显式给了 log 的（测试）以那个为准。
let logSink = null;
function setGatewayLog(fn) { logSink = typeof fn === 'function' ? fn : null; }
let shared = null;
function getGateway(options = {}) {
  if (!shared || shared.closed) shared = new McpGateway(options);
  else if (options.dataDir && !shared.dataDir) shared.dataDir = options.dataDir;
  if (options.log && !shared.logFn) shared.logFn = options.log;
  return shared;
}
function peekGateway() { return shared; }
function shutdownGatewaySync() { const g = shared; shared = null; return g ? g.shutdownSync() : 0; }
function resetGatewayForTest() { if (shared) { try { shared.shutdownSync(); } catch { /* 测试收尾 */ } } shared = null; }

module.exports = { McpGateway, Upstream, Reply, getGateway, peekGateway, shutdownGatewaySync, resetGatewayForTest, setGatewayLog,
  expandVars, resolveCommand, spawnPlan, escapeCmdArgument, envGet, envSet, RELAY_NAME, RELAY_SOURCE, IDLE_MS, LIST_ONLY_IDLE_MS, LIST_CAP, statefulServer, statefulTools, defaultKillTreeSync, defaultKillTree, callTimeoutMs };
