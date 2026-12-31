'use strict';

// 公司模型反代的起停（随 Hub 起停）：独立的 ELECTRON_RUN_AS_NODE 子进程、隐藏窗口、只听 127.0.0.1。
// - 「自有 API」里任一工具选了「公司模型」才启动；Hub 退出时先请它自己停，再兜底结束进程。
// - 进程意外退出自动拉起一次；再退出就停下，在界面上用人话说明原因，日志在 diagnostics/company-model-proxy.log。
// - 每 5 秒读一次状态：号被限流时同步到账号页的「避让」。
// - 换号、退回个人号的提示是要手动关掉的常驻提示条（2.6 秒的轻提示来不及看），同一类原因本次 Hub 运行只弹第一次，
//   之后的换号照常记在日志和账号页，不再打扰。
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const POLL_MS = 5_000;
// 定时读状态时，反代回的状态和显示文字都没变就不广播，但最多隔这么久仍广播一次（2026-11-25 R40b：原来每 5 秒无条件广播一次）。
// Even when nothing changed, the polled status is re-broadcast at least this often.
const POLL_REPUBLISH_MS = 60_000;
const READY_TIMEOUT_MS = 15_000;
const RETRYABLE_UPSTREAM = new Set(['SIGNER_NATIVE_FILES_MISSING', 'SIGNER_INIT_TIMEOUT', 'SIGNER_INIT_NO_STAMP', 'SIGNER_INIT_CLI_FAILED', 'STARTUP_FAILED']);
const READY_WAIT_MS = 90_000; // 新建会话时最多等上游准备 90 秒（首次签名初始化实测约 11 秒）
const DRAIN_POLL_MS = 2_000;
const DRAIN_MAX_MS = 10 * 60_000;

// 反代进程不走外网代理（2026-12-07）：它只连内网网关和公司上游，继承的代理变量（配合 NODE_USE_ENV_PROXY）会让请求绕到外网代理。
// 原值放进 AI_HUB_INHERITED_PROXY_ENV：反代首次签名时起的 CodeAgent 命令行照旧拿回这些变量（core/company-proxy/signer-init.mjs），行为不变。
const PROXY_ENV_NAMES = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY'];
function stripProxyEnv(env) {
  const kept = {};
  for (const name of PROXY_ENV_NAMES) if (env[name] !== undefined) { kept[name] = env[name]; delete env[name]; }
  delete env.AI_HUB_INHERITED_PROXY_ENV;
  if (Object.keys(kept).length) env.AI_HUB_INHERITED_PROXY_ENV = JSON.stringify(kept);
  return env;
}

function serverScript() {
  const file = path.join(__dirname, '..', 'core', 'company-proxy', 'server.mjs');
  // 打包后 ESM 模块放在 app.asar.unpacked（package.json asarUnpack），子进程直接从磁盘加载。
  return file.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

// 公司内网的 HTTPS 证书由公司根证书签发，只在 Windows 系统证书库里，Node 自带的证书表没有。
// 反代进程（Electron 内置 Node，ELECTRON_RUN_AS_NODE）用 --use-system-ca 读系统证书库（Electron 41 / Node 24 已实测支持）；
// 运行时不认这个参数时不加，由 server.mjs 启动时把系统根证书并进默认证书表兜底。
function systemCaArgs(flags = process.allowedNodeEnvironmentFlags) {
  try { return flags && flags.has('--use-system-ca') ? ['--use-system-ca'] : []; } catch { return []; }
}

const NOTICE = {
  // 读图转述（会话标识 feature-vision…）按名请求目录外的看图模型，号池没有时路由会退到个人号；用户的会话并没换号，读图自己有进度和失败提示，不弹这条。
  fallback_personal: e => /^feature-vision(?:$|-)/.test(String(e.session || '')) ? '' : e.reason === 'model'
    ? `公司模型：号池里没有对 ${e.model || '这个模型'} 有权限的号（各号能用的模型见「Token」页），这个会话已改用你的个人 CodeAgent 账号。`
    : '公司模型：号池里的号暂时都用不了，这个会话已改用你的个人 CodeAgent 账号。',
  credential_failed: e => e.account === 'personal' ? '公司模型：你自己的 CodeAgent 登录读不出来（可能已过期），请打开 CodeAgent 命令行登录一下，登录后自动恢复。'
    : `公司模型：号池账号 ${e.account} 的登录信息读不出来（可能已过期），已换号；请到「Token」页重新登录这个号。`,
  rate_limited: e => `公司模型：${e.account === 'personal' ? '个人账号' : '号池账号 ' + e.account}${e.model ? ' 的 ' + e.model : ''} 被限流，冷却后再用${e.model ? '（这个号的其他模型照常可用）' : ''}，会话已自动换号。`,
};

// 「同一类」：限流换号一类；退回个人号按原因分（缺模型权限再按模型分）；登录读不出按号分。
function noticeKey(event) {
  if (event.type === 'fallback_personal') return `fallback:${event.reason === 'model' ? 'model:' + String(event.model || '').toLowerCase() : 'pool'}`;
  if (event.type === 'credential_failed') return `credential:${event.account || ''}`;
  return event.type;
}

// 给提示闸门（core/notice-gate.js）的分类：个人账号登录读不出来要用户去登录（blocking）；
// 换号、退回个人号、限流冷却、反代收尾、号池账号登录失效（已换号）都已自动处理，只进日志（auto）。
function noticeKindFor(event = {}) {
  if (event.type === 'credential_failed') return event.account === 'personal' ? 'blocking' : 'auto';
  return ['fallback_personal', 'rate_limited', 'proxy_draining'].includes(event.type) ? 'auto' : undefined;
}

class CompanyProxyService {
  constructor({ dataDir, isEnabled, listSessions = null, onNotice = () => {}, onStatus = () => {}, logger = console, mock = process.env.AI_HUB_COMPANY_PROXY_MOCK === '1', safeStorage = null } = {}) {
    this.dataDir = dataDir;
    this.safeStorage = safeStorage; // API 网关 Key 的解密（core/api-gateway.js）
    this.isEnabled = isEnabled;
    this.listSessions = typeof listSessions === 'function' ? listSessions : null;
    this.onNotice = onNotice;
    this.onStatus = onStatus;
    this.logger = logger;
    this.mock = mock;
    this.okCounts = new Map(); // account id -> 反代里成功请求数，涨了就标记这个号的额度读数待刷新
    this.child = null;
    this.endpoint = null;
    this.state = 'stopped';
    this.message = '';
    this.restarts = 0;
    this.stopping = false;
    this.starting = null;
    this.timer = null;
    this.seenEvents = new Set();
    this.noticeKeys = new Set();
    this.lastStatus = null;
    this.draining = null;
    this.drainCancelled = false;
    this.polling = null;
  }

  proxy() { return require('../core/company-model-proxy'); }
  // Hub 建会话用的那条 codeagent 命令读到的版本（codeagent-version-probe：8 秒超时、10 分钟内复用）；读不到返回 ''。
  async hubCodeAgentVersion() {
    const command = require('../core/codeagent-config').resolveCodeAgentConfig(process.env).command;
    const version = await require('../core/codeagent-version-probe').codeagentVersion(command);
    return /^\d[0-9A-Za-z.+-]{0,40}$/.test(String(version || '')) ? String(version) : '';
  }
  logPath() { return path.join(this.dataDir, 'diagnostics', 'company-model-proxy.log'); }

  status() {
    const s = this.lastStatus;
    return { state: this.state, message: this.message, pid: this.child?.pid || null, port: this.endpoint?.port || null,
      mock: this.mock, restarts: this.restarts, accounts: s?.router?.accounts || [], events: (s?.router?.events || []).slice(-10),
      stats: s?.stats || null, log: this.logPath(), code: s?.code || null, missing: Array.isArray(s?.missing) ? s.missing.slice(0, 10) : [],
      // API 网关：是否配置好、哪些会话首包前在排队（session tag -> { waitedMs, attempt }），给会话里的「网关排队中」提示用。
      gateway: s?.gateway || { configured: false, waiting: {} },
      catalogPending: s?.modelCatalog?.initializing === true,
      catalogError: s?.modelCatalog?.source === 'builtin' ? (s?.modelCatalog?.lastError || null) : null,
      zone: s?.zone || null, chosenZone: this.proxy().chosenZone(this.dataDir), firstInit: s?.firstInit || null,
      sessionAccounts: this.sessionAccounts(s?.router?.assignments),
      // 会话 → 号 id：侧栏额度按反代会话实际用的号显示（renderer/company-route-view.js quotaTarget），不显示在界面文字里。
      sessionAccountIds: s?.router?.assignments && typeof s.router.assignments === 'object' ? { ...s.router.assignments } : {} };
  }

  // session tag -> account alias（个人 / 号 N，same numbering as the account page; never the account id）.
  sessionAccounts(assignments) {
    if (!assignments || typeof assignments !== 'object') return {};
    let aliases = new Map();
    try { aliases = require('../core/codeagent-quota').aliasMap(this.dataDir); } catch { aliases = new Map(); }
    const out = {};
    for (const [tag, id] of Object.entries(assignments)) out[tag] = aliases.get(id) || (id === 'personal' ? '个人' : '号池账号');
    return out;
  }

  // 设置里选区域（'' = 自动识别）：写进 upstream.json，再重启反代让它按新区域拼上游地址。
  async setZone(zone) {
    this.proxy().setUpstreamZone(this.dataDir, zone);
    let enabled = false;
    try { enabled = !!this.isEnabled(); } catch { enabled = false; }
    return enabled ? this.restart() : this.status();
  }

  // 定时读到的状态：和上次广播时的原始状态、显示状态都一样，就只更新内存里的值，不重算界面状态、不广播。
  publishPolled(state, message, raw) {
    let sig;
    try { sig = `${state}\n${message}\n${JSON.stringify(raw)}`; } catch { sig = null; }
    const now = Date.now();
    if (sig && sig === this.polledSig && this.state === state && this.message === message && now - this.polledAt < POLL_REPUBLISH_MS) return;
    this.polledSig = sig; this.polledAt = now;
    this.setState(state, message);
  }

  setState(state, message = '') {
    this.state = state; this.message = message;
    try { this.onStatus(this.status()); } catch { /* UI only */ }
  }

  async syncWithConfig() {
    let enabled = false;
    try { enabled = !!this.isEnabled(); } catch { enabled = false; }
    if (enabled) {
      this.cancelDrain();
      return this.ensureRunning().catch(error => { this.logger.warn?.('[company-proxy] ' + error.message); return this.status(); });
    }
    if (this.child) await this.stopWhenIdle();
    return this.status();
  }

  // The last tool using the company model was switched off: requests already on their way finish first, then the
  // proxy stops. Sessions opened earlier with the company model stop answering afterwards, which the notice says.
  async stopWhenIdle({ pollMs = DRAIN_POLL_MS, maxMs = DRAIN_MAX_MS } = {}) {
    if (this.draining) return this.draining;
    const inFlight = async () => {
      try { const s = await this.request('/admin/status'); this.lastStatus = s; return Number(s?.stats?.inFlight || 0) + Number(s?.stats?.queued || 0) + Number(s?.stats?.gateway?.inFlight || 0); }
      catch { return 0; }
    };
    let busy = await inFlight();
    if (!busy) { await this.stop(); return this.status(); }
    const deadline = Date.now() + maxMs;
    this.drainCancelled = false;
    this.setState('draining', `已没有工具选「公司模型」：等正在进行的 ${busy} 个公司模型请求结束后再停下反代。之前用公司模型开的会话之后再发消息会失败，需要时请到 Token 页「部门 API」点该工具的「设置」，重新选回「公司模型」。`);
    try { this.onNotice({ type: 'proxy_draining', text: this.message, persistent: true }); } catch { /* UI only */ }
    this.draining = (async () => {
      while (!this.drainCancelled && busy && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, pollMs));
        busy = await inFlight();
      }
      if (!this.drainCancelled) await this.stop();
      return this.status();
    })().finally(() => { this.draining = null; });
    return this.draining;
  }

  cancelDrain() {
    if (!this.draining) return;
    this.drainCancelled = true;
    if (this.child) this.setState('running', '公司模型反代运行中');
  }

  // 新建公司模型会话前用：反代刚启动、还在准备上游（含首次签名初始化，约 10–20 秒）时等它准备好，
  // 而不是直接报「创建失败」（2026-11-07 公司真机：首次用公司模型点「创建会话」就失败）。
  // 只等「准备中」；区域未知、登录缺失这类要用户处理的情况立即返回，由调用方报原因。
  async ensureReady({ timeoutMs = READY_WAIT_MS, stepMs = 500, retryGapMs = 60_000, waitForCatalog = false } = {}) {
    let status = await this.ensureRunning();
    const deadline = Date.now() + timeoutMs;
    // 首次签名初始化暂时性失败（反代停在「未就绪」）：下一个调用方来时请反代重做一次（每分钟最多一次，反代自己限 2 次），
    // 接着照「准备中」等，不让第一次失败把之后所有功能都卡死（2026-12-06 全新用户验收）。
    if (status.state === 'not-ready' && RETRYABLE_UPSTREAM.has(status.code) && Date.now() - (this.upstreamRetryAt || 0) >= retryGapMs) {
      this.upstreamRetryAt = Date.now();
      try {
        const r = await this.request('/admin/retry-upstream', { method: 'POST' });
        if (r?.retrying) { await this.poll(); status = this.status(); }
      } catch { /* 旧版反代没有这个入口：照原样返回 */ }
    }
    // 签名完成时，首次模型目录可能还没落盘。复用本轮查询和原超时，不另发请求拉目录。
    const pendingCatalog = s => waitForCatalog && s.state === 'running' && s.catalogPending;
    const preparing = s => pendingCatalog(s) || s.state === 'starting' || (s.state === 'not-ready' && (!s.code || s.code === 'INITIALIZING'));
    while (preparing(status) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, stepMs));
      if (this.child && this.state !== 'starting') await this.poll();
      status = this.status();
    }
    if (pendingCatalog(status)) return { ...status, state: 'not-ready', code: 'CATALOG_PENDING',
      message: '公司模型反代还没准备好，模型列表仍在加载，这次没有建会话。请稍后再试。' };
    if (waitForCatalog && status.state === 'running' && status.catalogError) {
      return { ...status, state: 'not-ready', code: 'CATALOG_FAILED',
        message: `公司模型反代还没读到模型列表（${status.catalogError}），这次没有建会话。请稍后再试。` };
    }
    return status;
  }

  async ensureRunning() {
    // 已在跑（含「上游未就绪」）就不再起第二个进程；要重读上游配置请用 restart()。
    if (this.child && (this.state === 'running' || this.state === 'not-ready')) return this.status();
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  async start() {
    this.stopping = false;
    this.endpoint = null;
    // 本进程的反代端口在就绪后才登记（core/company-model-proxy.js noteLiveEndpoint）；启动前先清掉上一轮的。
    this.proxy().noteLiveEndpoint(this.dataDir, null);
    const endpoint = this.proxy().ensureEndpoint(this.dataDir);
    fs.mkdirSync(path.dirname(this.logPath()), { recursive: true });
    const stateFile = path.join(this.proxy().proxyDir(this.dataDir), 'proxy-state.json');
    const env = { ...process.env, AI_HUB_COMPANY_PROXY_KEY: endpoint.key };
    env.AI_HUB_STRICT_MODEL_SELECTION = require('../core/coding-model-policy').enabled() ? '1' : '0';
    // 个人账号目录用 Hub 认定的那一个（AI_HUB_CODEAGENT_CONFIG_DIR / 设置 / 采用的继承值 / 默认 ~/.cac），显式交给反代：
    // 反代读凭据、首次签名探测起的 CodeAgent 都按 CODEAGENT3_CONFIG_DIR 走，原样继承时会落到用户环境变量或默认 ~/.cac，
    // 而不是 Hub 会话实际用的目录（2026-11-28 公司真机：隔离实例的签名探测起的 serve 用了真实 ~/.cac）。
    try { const dir = require('../core/codeagent-config').resolveCodeAgentConfig(process.env).configDir; if (dir) env.CODEAGENT3_CONFIG_DIR = dir; }
    catch (error) { this.logger.warn?.('[company-proxy] CodeAgent config dir not resolved: ' + error.message); }
    // Hub 认定的 CodeAgent 安装目录（自动发现 / 手选的那份，能跟进 npm 转发入口）交给反代，作为它查找安装目录的第一个候选。
    delete env.AI_HUB_CODEAGENT_INSTALL_DIR;
    try { const dir = require('../core/codeagent-config').codeagentInstallDir(process.env); if (dir) env.AI_HUB_CODEAGENT_INSTALL_DIR = dir; }
    catch (error) { this.logger.warn?.('[company-proxy] CodeAgent install dir not found: ' + error.message); }
    // 同一份 CodeAgent 的版本号：反代自己读注册表和 codeagentcli --version 都读不到时（反馈「公司上游信息不全：缺 CodeAgent 版本」），
    // 用 Hub 建会话时读到的那个（10 分钟内复用，最多等 8 秒），不让用户手填。
    delete env.AI_HUB_CODEAGENT_VERSION;
    if (!this.mock && env.AI_HUB_CODEAGENT_INSTALL_DIR) {
      const version = await this.hubCodeAgentVersion().catch(() => '');
      if (version) env.AI_HUB_CODEAGENT_VERSION = version;
    }
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
    delete env.NODE_OPTIONS;
    stripProxyEnv(env);
    this.proxy().applyNoProxy(env);
    // API 网关（部门 API key）：地址、模型表和解密后的 Key 只经环境变量交给反代进程，不写文件、不进日志。
    for (const name of ['AI_HUB_API_GATEWAY_URL', 'AI_HUB_API_GATEWAY_KEY', 'AI_HUB_API_GATEWAY_MODELS', 'AI_HUB_API_GATEWAY_MODEL',
      'AI_HUB_API_GATEWAY_FIRST_MS', 'AI_HUB_API_GATEWAY_GROUP', 'AI_HUB_API_GATEWAY_NO_THINK', 'AI_HUB_API_GATEWAY_NATIVE', 'AI_HUB_API_GATEWAY_FAST', 'AI_HUB_API_GATEWAY_CHAT_ONLY',
      'AI_HUB_API_GATEWAY_HEADER', 'AI_HUB_API_GATEWAY_PROTOCOL', 'AI_HUB_API_GATEWAY_SOURCES']) delete env[name];
    const g = this.gatewaySettings();
    // 首字时间（一键体检测的）与分组：反代据此定各模型的首包等待上限、把「分组下没有渠道」讲成人话。
    if (g?.baseURL) Object.assign(env, { AI_HUB_API_GATEWAY_URL: g.baseURL, AI_HUB_API_GATEWAY_KEY: g.apiKey,
      AI_HUB_API_GATEWAY_HEADER: JSON.stringify(g.headerAuth), AI_HUB_API_GATEWAY_PROTOCOL: g.protocol,
      AI_HUB_API_GATEWAY_BEARER: g.bearer ? '1' : '',
      AI_HUB_API_GATEWAY_MODELS: g.models.join(','), AI_HUB_API_GATEWAY_MODEL: g.model,
      AI_HUB_API_GATEWAY_FIRST_MS: JSON.stringify(g.firstTokenMs || {}), AI_HUB_API_GATEWAY_GROUP: g.group || '',
      AI_HUB_API_GATEWAY_NO_THINK: (g.noThinking || []).join(','), AI_HUB_API_GATEWAY_NATIVE: (g.nativeMessages || []).join(','),
      AI_HUB_API_GATEWAY_CHAT_ONLY: (g.chatOnly || []).join(','), AI_HUB_API_GATEWAY_NATIVE_AUTO: g.nativeAuto === false ? '0' : '1',
      AI_HUB_API_GATEWAY_FAST: g.fastModel || '' });
    // 其他命名 API 源（R2）：一并经环境变量交给反代（含解密后的 Key，反代读进内存后立刻从环境里删掉）。
    const allSources = g?.sources || this.gatewaySources();
    this._activeSourceIds = new Set(allSources.map(x => x.id));
    const extra = allSources.filter(x => x.id !== 'default');
    if (extra.length) env.AI_HUB_API_GATEWAY_SOURCES = JSON.stringify(extra);
    const args = [...systemCaArgs(), serverScript(), '--data-dir', this.dataDir, '--port', String(endpoint.port || 0), '--parent-pid', String(process.pid)];
    if (this.mock) args.push('--mock-upstream');
    this.setState('starting', '公司模型反代正在启动…');
    const logFd = fs.openSync(this.logPath(), 'a');
    let child;
    try {
      child = spawn(process.execPath, args, { env, windowsHide: true, detached: false, stdio: ['ignore', logFd, logFd] });
    } finally { fs.closeSync(logFd); }
    this.child = child;
    child.once('error', error => this.logger.warn?.('[company-proxy] launch failed: ' + error.message));
    child.once('exit', (code, signal) => this.onExit(child, code, signal));
    const ready = await this.waitForState(child, stateFile);
    if (!ready) {
      // Stopped while starting (stop() or the setting switched off): stay "stopped", it is not a failure.
      if (this.stopping) return this.status();
      // Our own kill of a process that never came up is not an "unexpected exit": no automatic restart for it.
      if (this.child === child) { this.child = null; try { child.kill(); } catch { /* gone */ } }
      this.setState('failed', '公司模型反代没能启动，详情见日志：' + this.logPath());
      throw new Error(this.message);
    }
    if (this.stopping || this.child !== child) return this.status();
    this.endpoint = { ...endpoint, port: ready.port, pid: child.pid };
    this.proxy().setEndpointPort(this.dataDir, ready.port);
    // 同一数据目录另一个 Hub 之后改写 endpoint.json，本进程新建的会话仍连自己的反代（反馈 38a58107）。
    this.proxy().noteLiveEndpoint(this.dataDir, { port: ready.port, key: endpoint.key });
    await this.replayActiveSessionEfforts();
    try {
      const extCli = require('../core/external-cli-proxy');
      if (extCli.isEnabled(this.dataDir)) extCli.syncExternalCli(this.dataDir, { endpoint: { port: ready.port, key: endpoint.key } });
    } catch (error) { this.logger.warn?.('[company-proxy] external CLI sync skipped: ' + error.message); }
    await this.poll();
    if (!this.timer) { this.timer = setInterval(() => void this.poll(), POLL_MS); this.timer.unref?.(); }
    // 个人令牌临期静默续期（2026-12-09，core/company-proxy/token-keeper.js）：反代在跑才需要；测试桩模式不起。
    if (!this.mock) this.startTokenKeeper();
    return this.status();
  }

  // 反代首次拉起或意外重启后，把内存活跃会话与 state.json 已存档的 Claude 公司模型会话最新思考档重推回反代内存表，避免退回启动令牌里的旧档。
  async replayActiveSessionEfforts() {
    const byId = new Map();
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dataDir, 'state.json'), 'utf8'));
      const diskList = Array.isArray(raw?.sessions) ? raw.sessions : Array.isArray(raw) ? raw : [];
      for (const s of diskList) {
        const sid = s?.hubId || s?.id;
        if (sid) byId.set(sid, s);
      }
    } catch { /* no state.json yet */ }
    if (this.listSessions) {
      try {
        for (const s of (this.listSessions() || [])) {
          const sid = s?.id || s?.hubId;
          if (sid) byId.set(sid, s);
        }
      } catch { /* ignore */ }
    }
    if (!byId.size) return;
    const apiRoute = require('../core/api-source-route');
    for (const [sid, s] of byId.entries()) {
      if (!/^claude(?:-resume)?$/.test(String(s.kind || ''))) continue;
      if (!apiRoute.companyEffortLevels(s)) continue;
      const eff = String(s.effort || '').trim().toLowerCase();
      if (!['low', 'medium', 'high'].includes(eff)) continue;
      await this.proxy().syncSessionEffort(this.dataDir, sid, eff).catch(() => {});
    }
  }

  startTokenKeeper() {
    try {
      if (!this.tokenKeeper) this.tokenKeeper = require('../core/company-proxy/token-keeper').createTokenKeeper({ dataDir: this.dataDir, logger: this.logger });
      this.tokenKeeper.start();
    } catch (error) { this.logger.warn?.('[company-proxy] token keeper not started: ' + error.message); }
  }
  stopTokenKeeper() { try { this.tokenKeeper?.stop(); } catch { /* ignore */ } }

  async waitForState(child, stateFile) {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || this.child !== child) return null;
      try {
        const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (state.pid === child.pid && state.port) return state;
      } catch { /* not yet */ }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
  }

  onExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.proxy().noteLiveEndpoint(this.dataDir, null);
    if (this.stopping) { this.setState('stopped'); return; }
    this.logger.warn?.(`[company-proxy] exited unexpectedly (code ${code}, signal ${signal})`);
    if (this.restarts < 1) {
      this.restarts++;
      this.setState('starting', '公司模型反代意外退出，正在自动重启…');
      void this.ensureRunning().catch(() => {});
      return;
    }
    this.setState('failed', '公司模型反代反复退出，已停止自动重启。请到 Token 页「部门 API」点任一工具的「设置」，选「公司模型」后点「重新启动模型通道」；详情见日志：' + this.logPath());
  }

  async request(pathname, { method = 'GET', timeoutMs = 3000, body } = {}) {
    const endpoint = this.endpoint;
    if (!endpoint?.port || endpoint.pid !== this.child?.pid) throw new Error('no endpoint');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`http://127.0.0.1:${endpoint.port}${pathname}`, { method, signal: controller.signal,
        headers: { authorization: `Bearer ${endpoint.key}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
      return await response.json();
    } finally { clearTimeout(timer); }
  }

  // 同一时刻只跑一次读状态（自动重试会让一次读状态拉长到几秒，不能和下一次定时读叠起来）。
  poll({ fresh = false } = {}) {
    // 显式查询已改变登录状态，先等旧读数落下，再读新状态。同期的刷新共用这次新读取。
    if (this.polling) return fresh ? this.polling.then(() => this.poll()) : this.polling;
    this.polling = this.pollOnce().finally(() => { this.polling = null; });
    return this.polling;
  }

  async pollOnce() {
    if (!this.child) return;
    let status;
    // 就绪探测：GET /admin/status 只读反代自己的状态，重复读没有副作用；反代刚起、本机端口一时连不上（ECONNREFUSED/ECONNRESET）
    // 这类偶发错误隔一秒再读一次（core/transient-retry.js），免得「上游准备中」的状态晚 5 秒才更新。关停（POST /admin/shutdown）不重试。
    try { status = await require('../core/transient-retry').retryOnce(() => this.request('/admin/status'), { label: 'company-proxy-status', budgetMs: 4500, ...(this.retryOptions || {}) }); }
    catch { return; }
    this.lastStatus = status;
    if (this.draining) { /* keep the draining message */ }
    else if (!status.ready) this.publishPolled('not-ready', status.message || '公司模型反代已启动，但公司上游还没准备好', status);
    else this.publishPolled('running', status.mock ? '公司模型反代运行中（模拟上游，仅用于测试）' : '公司模型反代运行中', status);
    this.noteUsage(status.router?.accounts);
    for (const event of status.router?.events || []) {
      const id = `${event.at}:${event.type}:${event.account || event.to || ''}:${event.session || ''}`;
      if (this.seenEvents.has(id)) continue;
      this.seenEvents.add(id);
      if (this.seenEvents.size > 500) this.seenEvents = new Set([...this.seenEvents].slice(-200));
      // 带模型的限流只冷却这个号的这个模型（反代自己按模型冷却）；不再把整个号标成暂停，免得 GLM 也显示用不了。
      if (event.type === 'rate_limited' && event.account && !event.model) {
        try {
          require('../core/codeagent-quota').markAvoid(this.dataDir, event.account, { source: 'error', kind: 'rate-limit',
            reason: '公司模型反代：上游限流（HTTP 429）', until: event.until || undefined });
        } catch { /* account page only */ }
      }
      const text = NOTICE[event.type]?.(event);
      const key = noticeKey(event);
      if (text && !this.noticeKeys.has(key)) {
        this.noticeKeys.add(key);
        try { this.onNotice({ type: event.type, text, account: event.account || event.to || null, persistent: true }); } catch { /* UI only */ }
      }
    }
  }

  // 反代每成功跑完请求，就把这个号的额度读数标成待刷新：和 CodeAgent 每轮结束一样（main.js markUsageDirty），
  // 打开额度面板时按 10 分钟冷却重读。反代重启后计数归零，只重新记基线。
  noteUsage(accounts) {
    if (!Array.isArray(accounts)) return;
    for (const a of accounts) {
      if (!a || typeof a.id !== 'string') continue;
      const ok = Number(a.ok) || 0, before = this.okCounts.get(a.id);
      this.okCounts.set(a.id, ok);
      if (before === undefined || ok <= before) continue;
      try { require('../core/codeagent-usage-menu').markUsageDirty(this.dataDir, a.id); } catch { /* 读数标记失败不影响反代 */ }
    }
  }

  // 解密后的网关设置（默认源没配 key 时顶层字段为空）；只在内存里交给反代进程。
  // sources：全部配好 Key 的命名 API 源（R2，含默认源）。停用的源也交给反代：停用只是启动中心不再展示，已经开着的会话照常能答。
  gatewaySettings() {
    try {
      const sources = this.gatewaySources();
      const def = sources.find(x => x.id === 'default');
      if (!sources.length) return null;
      return def ? { ...def, sources } : { sources };
    } catch (error) { this.logger.warn?.('[company-proxy] API gateway config unreadable: ' + error.message); return null; }
  }
  gatewaySources() {
    const gateway = require('../core/api-gateway');
    let ids = ['default'];
    try { ids = require('../core/api-sources').ids(this.dataDir); } catch { /* 读不到 sources.json 时只有默认源 */ }
    const out = [];
    for (const id of ids) {
      try {
        const scope = gateway.scope(this.dataDir, id);
        const view = gateway.read(scope);
        if (!view.keySet || !view.baseURL) continue;
        const connection = gateway.resolveConnection(scope, {}, this.safeStorage);
        out.push({ id, ...connection, models: gateway.allModels(scope), model: view.model,
          firstTokenMs: gateway.firstTokenMs(scope), group: view.group || '', noThinking: view.noThinking || [],
          nativeMessages: gateway.nativeMessages(scope), fastModel: view.fastModel || '',
          // Claude 会话自动直通 /v1/messages（2026-12-16）：能力表「改回转 chat」的模型名单；自动直通只给默认源（命名源保存时已探测过整源支不支持），
          // 整体开关只认环境变量 AI_HUB_API_GATEWAY_NATIVE_AUTO=0（应急切回老路径）。
          chatOnly: view.claudeChatOnly || [], nativeAuto: gateway.nativeAuto(scope, view) });
      } catch (error) { this.logger.warn?.(`[company-proxy] API source ${id} unreadable: ` + error.message); }
    }
    return out;
  }

  // 启动中心「刷新模型」：让反代马上重拉各账号的 CodeAgent 模型目录（5 个号顺序拉，通常几秒；单号最长 30 秒）。
  // 反代还没起（没用过公司模型）就先起它，起来时本来就会拉一次，这次请求等那一次拉完。
  async refreshModels() {
    const status = await this.ensureReady();
    if (status.state !== 'running') throw new Error(status.message || '公司模型暂时用不了');
    const refreshed = await this.request('/admin/refresh-models', { method: 'POST', timeoutMs: 180000 });
    if (refreshed?.ok && refreshed?.changed) {
      try {
        const extCli = require('../core/external-cli-proxy');
        if (extCli.isEnabled(this.dataDir)) extCli.syncExternalCli(this.dataDir, { endpoint: this.endpoint });
      } catch (error) { this.logger.warn?.('[company-proxy] external CLI model sync skipped: ' + error.message); }
    }
    return refreshed;
  }

  // API 网关的 Key / 地址 / 模型表改了：反代在跑就热更新（不重启，不打断别的会话）；没在跑按配置决定要不要起。
  // 返回值里 gatewayStale=true 表示反代在跑但没收到新设置（新模型表要等反代下次启动才生效），调用方据此提示用户。
  // extra.forgetNative：要清掉「不支持直通」记忆的模型（能力表「恢复原生」）；反代没在跑时直接改记忆文件（反代下次启动读到的就是清过的）。
  async applyGatewayChange(extra = {}) {
    let gatewayStale = false;
    // 反代正在启动（例如刚把某个功能切到部门 key）：等它起好再热更新，免得把「还没起好」误报成要重启 Hub。
    if (this.starting) await this.starting.catch(() => {});
    if (this.child) {
      // 失败（极少见：本机反代正忙到 3 秒不响应）时：换 key / 模型不重启反代，免得打断别的会话，新设置在反代下次启动时生效；
      // 删除 key 则必须立刻生效，重启反代，不让它继续用已删的 key。
      const settings = this.gatewaySettings();
      const nextIds = new Set((settings?.sources || []).map(x => x.id));
      const removedAny = !!(this._activeSourceIds && [...this._activeSourceIds].some(id => !nextIds.has(id)));
      try {
        await this.request('/admin/gateway', { method: 'POST', body: { ...(settings || {}), ...(extra.forgetNative ? { forgetNative: extra.forgetNative } : {}) } });
        this._activeSourceIds = nextIds;
      } catch (error) {
        this.logger.warn?.('[company-proxy] gateway hot update failed: ' + error.message);
        if (!settings || removedAny) await this.restart(); else gatewayStale = true;
      }
    } else if (Array.isArray(extra.forgetNative) && extra.forgetNative.length) {
      try { require('../core/api-gateway').forgetNativeMemory(this.dataDir, extra.forgetNative); } catch (error) { this.logger.warn?.('[company-proxy] native memory not cleared: ' + error.message); }
    }
    const status = await this.syncWithConfig();
    return gatewayStale ? { ...status, gatewayStale } : status;
  }

  async restart() {
    this.restarts = 0;
    await this.stop();
    return this.ensureRunning();
  }

  async stop() {
    this.stopping = true;
    this.stopTokenKeeper();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const child = this.child;
    if (!child) { this.setState('stopped'); return; }
    try { await this.request('/admin/shutdown', { method: 'POST', timeoutMs: 1500 }); } catch { /* fall through to kill */ }
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } resolve(); }, 2500);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (this.child === child) this.child = null;
    this.proxy().noteLiveEndpoint(this.dataDir, null);
    this.setState('stopped');
  }

  // Synchronous last resort for process exit paths.
  killNow() {
    this.stopping = true;
    this.stopTokenKeeper();
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    try { this.child?.kill(); } catch { /* gone */ }
  }
}

// ensureReady 等完后给新建会话的报错（2026-12-09）：还在「准备中」（starting / 首次签名初始化）时说清已等多久、这次没建会话，
// 文案以「公司模型反代还没准备好」开头，好落到 core/known-issues.js 的 company-proxy-not-ready（「等它就绪后重试」按钮）；
// 原来直接抛初始化进度那句话，匹配不上任何已知解法，用户只看到通用卡（starting 时甚至不报、照样去建一个必然失败的会话）。
// 真失败（账号没模型、崩溃等）照原文报；已就绪返回空串。
function readyFailureMessage(status, waitedMs) {
  const state = status?.state;
  if (state === 'starting' || (state === 'not-ready' && (!status.code || status.code === 'INITIALIZING'))) {
    const s = Math.max(1, Math.round((Number(waitedMs) || 0) / 1000));
    const step = state === 'starting' ? '模型通道启动' : '首次签名初始化';
    return `公司模型反代还没准备好：${step}已等了 ${s} 秒还在进行（平时 10–20 秒，CodeAgent 第一次启动或电脑很忙时会更久），这次没有建会话。点「等它就绪后重试」，好了会自动再建一次。`;
  }
  if (state === 'failed' || state === 'not-ready') return status.message || '公司模型反代还没准备好';
  // 启动途中被停下（stopped）或正在排空停下（draining）：同样不放行去建一个连不上的会话（审查 1080e509 P1-1）。
  if (state && state !== 'running') return '公司模型反代没能启动：模型通道已停下，这次没有建会话。点「重新启动模型通道」后再新建。';
  return '';
}

module.exports = { readyFailureMessage, stripProxyEnv, CompanyProxyService, serverScript, systemCaArgs, noticeKey, noticeKindFor, NOTICE };
