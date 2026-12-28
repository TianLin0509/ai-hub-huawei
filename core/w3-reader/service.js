'use strict';
// w3 只读取数（2026-12-08）：给 Claude / CodeAgent / Codex 会话挂一个只读 MCP「w3_reader」，
// Agent 给一个公司内网网页地址，Hub 借本机已有的 w3 登录读回标题和正文文本。
// 取数顺序（都不需要用户另装、另配任何东西）：
//   1. 员工助手本机服务（core/weclaw-fetch.js）：装了且在线时 2–4 秒、不起浏览器；接口地址（JSON）跳过这一步；
//   2. w3 登录中心（main/w3-login-center.js 的 withPage）：临时上下文里打开页面，Hub 用固定脚本只取标题与正文，用完即销毁；
//   3. 都不行：一句人话原因 + 下一步（多半是「点右上角 w3 胶囊登录」或「开 xGate 免密」）。
// 底线（与登录中心原则一致）：
//   - Agent 只能给地址；执行什么脚本由 Hub 固定，Cookie、令牌、页面脚本能力都不经 Agent 的手；
//   - 只读公司域名下的站点（core/w3-reader/policy.js），不读 IP、本机和公网；
//   - 不挂给带特殊用途的会话：对外联动（内容会转出本机）、群聊成员、分身、自动任务、访客、远端 CodeAgent 等
//     （opts.purpose / meetingId / autonomous / visitorAccess / codeagentRemote）；前序提供者用 {} 表示「这个会话不挂任何 MCP」的也照办；
//     本机组队侧栏成员（hubTeamMember）可以挂：本机自用的组队调研常要读 w3 / 内源文档，没有对外出口；
const fs = require('node:fs');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const path = require('node:path');
const policy = require('./policy');
const searchMod = require('./search');

const FEATURE = 'w3-reader';
const NEED_LOGIN = 'w3 还没登录或登录已过期：请用户在 HUB-H 右上角的 w3 胶囊点「登录 w3」（开通 xGate 免密后会自动登录），登好后再读';
const leftCompany = () => ({ ok: false, code: 'left-company', message: '页面跳到了公司站点之外，按规则不读取它的内容' });
const RATE_MAX = 30;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const CENTER_TIMEOUT_MS = 60 * 1000;
const CENTER_LOGIN_GRACE_MS = 30 * 1000;
const WECLAW_TIMEOUT_MS = 15 * 1000;
// 一次调用从排队起最多 85 秒（MCP 进程等 100 秒）：排队超过 25 秒直接回「忙」，免得 Agent 超时重试、在队尾堆出没人要的读取。
const TOTAL_MS = 85 * 1000;
const QUEUE_MAX_MS = 25 * 1000;
const MIN_CENTER_MS = 15 * 1000;
const MAP_MAX = 500;   // 通行证与限流记录的上限：超了淘汰最老的，常驻不膨胀

// 在页面里执行的固定脚本：等正文稳定（单页应用晚渲染）最多约 6 秒，返回标题、最终地址与正文文本。
const EXTRACT_SCRIPT = `(async () => {
  const grab = () => (document.body ? document.body.innerText || '' : '');
  let text = grab(), last = -1;
  for (let i = 0; i < 12 && (text.length < 200 || text.length !== last); i += 1) {
    last = text.length;
    await new Promise(r => setTimeout(r, 500));
    text = grab();
  }
  const links = [...document.querySelectorAll('a[href]')].slice(0, 400).map(a => ({ text: String(a.innerText || a.title || '').trim().slice(0, 120), href: a.href }));
  return { title: String(document.title || '').slice(0, 300), href: location.href, text: text.slice(0, 400000), links };
})()`;

const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// 「到了目标站点」：https、443、公司域名下、不是单点登录站点的任一主机（目标页可能跳到同公司的另一个子站）。
// insecureTest 只给本机假门户测试（http + 任意端口），生产实例不传。
function readyPattern(domain, { insecureTest = false } = {}) {
  const scheme = insecureTest ? 'https?' : 'https', port = insecureTest ? '(?::\\d+)?' : '(?::443)?';
  return new RegExp(`^${scheme}://(?!(?:login|sso|uniportal)\\.)(?:[a-z0-9-]+\\.)*${escapeRe(String(domain).toLowerCase())}${port}(?:/|$)`, 'i');
}

function eligibleSession({ kind, opts = {} } = {}, kinds = require('../ai-kinds')) {
  if (!opts || opts.purpose || opts.meetingId || opts.autonomous || opts.visitorAccess || opts.codeagentRemote) return false;
  const base = String(kind || '').replace(/-resume$/, '');
  if (base === 'claude') return true;
  if (base === 'deepseek-legacy') return true;
  try { if (require('../acp-profiles').isAcpKind(base)) return true; } catch { /* 没有 ACP 外壳 */ }
  try { if (require('../deepseek-claude-profile').isDeepSeekClaudeKind(base)) return true; } catch { /* 没有这一外壳 */ }
  return !!(kinds.isCodeAgentKind?.(base) || kinds.isCodexCliKind?.(base));
}

// #1870：登录中心的 Edge 没起来（多为安全管道 pipe-unsupported，本次运行不再走登录中心）且没进写阶段 → 退回原来的登录方式：
// 不带登录中心页面调 runInEdge，按默认复制本机 Edge 登录态（main/company-edge-capture.js 旧路）。已取消、暂停、写阶段已进入的不重试。
const legacyFallbackOk = r => !!r && !r.ok && r.launchFailed === true && r.writePhaseEntered !== true && !r.aborted && !r.paused;
const centerPaused = c => { try { return c?.isPaused?.() === true; } catch { return false; } };
const PAUSED_RESULT = () => ({ ok: false, code: 'need-login', needsLogin: true, paused: true, message: '已退出 w3 登录，自动登录已暂停：需要读 w3 时请用户先重新登录 w3，再读' });
const LEGACY_NEED_LOGIN = 'w3 登录中心在这台电脑上用不了，已改用本机 Edge 的登录状态，但 Edge 里还没登录 w3：请用户在本机 Edge 里打开并登录一次 w3，登好后再读';

// mountWhen 出错按「用不上」处理：少挂一个工具不影响会话本身。
const mountableNow = fn => { try { return fn() === true; } catch { return false; } };

// 只为明确要求站点首页的只读窗口设置。门户用公司发文已登记的 HTTPS 首页。
// 3MS 首页可能回跳同站 HTTP。在发出请求前只允许一次同主机、无参数的普通页面升级。
function homeTarget(url, domain) {
  const site = String(domain || '').toLowerCase().replace(/\.$/, '');
  if (url === 'https://3ms.' + site + '/') return url;
  const origin = 'https://w3.' + site;
  if (!url.startsWith(origin + '/')) return '';
  const target = origin + require('../company-forum/sites').siteById('w3').home;
  return url === origin + '/' || url === target ? target : '';
}

function readerHome(url, domain) {
  const target = homeTarget(url, domain);
  if (!target) return null;
  const root = new URL(target);
  const portal = root.hostname.startsWith('w3.');
  const stop = new AbortController();
  let upgraded = false;
  const hint = portal ? 'W3 门户无法保持 HTTPS 连接，未读取页面。请核对门户登录和链接。'
    : '3MS 首页无法保持 HTTPS 连接，未读取首页。查资料时可用 w3_search 搜索 3ms，再打开对应文章。';
  const upgrade = (u, method, body) => {
    const path = u.pathname;
    if (!upgraded && !stop.signal.aborted && method === 'GET' && !body && u.protocol === 'http:' &&
        u.hostname === root.hostname && !u.port && !u.username && !u.password && !u.search && !u.hash &&
        /^\/(?:[a-z0-9_-]{1,48}\/){0,4}(?:[a-z0-9_-]{1,48}(?:\.html?)?)?$/i.test(path) &&
        !/(?:login|sign[_-]?in|callback|password)/i.test(path) && !policy.looksLikeApi(u.href)) {
      const next = policy.cleanSearchUrl(u.href, domain);
      if (next.ok && next.url === root.origin + path) {
        upgraded = true;
        return { redirectURL: next.url };
      }
    }
    stop.abort();
    return { cancel: true };
  };
  return { target, upgrade, signal: stop.signal, hint };
}

class W3Reader {
  constructor({ dataDir, center = () => null, weclaw = null, weclawCli = null, domain = () => '', runInEdge = null, now = () => Date.now(), logger = console,
    nodeExecutable = process.execPath, rateMax = RATE_MAX, rateWindowMs = RATE_WINDOW_MS, centerTimeoutMs = CENTER_TIMEOUT_MS,
    totalMs = TOTAL_MS, queueMaxMs = QUEUE_MAX_MS, allowInsecureTestOrigin = false, mountWhen = null } = {}) {
    this.dataDir = dataDir;
    // 按需挂载（2026-12-10 包2#2）：给新会话挂工具前问一句「现在用得上吗」（main.js 传：w3 已登录或装了员工助手）；不传＝照旧总挂。
    this.mountWhen = typeof mountWhen === 'function' ? mountWhen : () => true;
    this.center = typeof center === 'function' ? center : () => center;
    this.weclaw = weclaw;
    this.weclawCli = weclawCli;
    this.domain = domain;
    this.runInEdge = runInEdge;
    this.now = now;
    this.logger = logger;
    this.nodeExecutable = nodeExecutable;
    this.rateMax = rateMax;
    this.rateWindowMs = rateWindowMs;
    this.centerTimeoutMs = centerTimeoutMs;
    this.totalMs = totalMs;
    this.queueMaxMs = queueMaxMs;
    this.insecureTest = allowInsecureTestOrigin === true;   // 只给本机假门户测试
    this.passes = new Map();     // 会话通行证 → 会话编号（每个会话一张，只发给挂了本 MCP 的会话）
    this.calls = new Map();      // 会话编号 → 最近调用时间
    this.queue = Promise.resolve();
    this.bridge = null;
    this.endpointFile = dataDir ? path.join(dataDir, 'w3-reader', 'endpoint.json') : '';
    this.mcpFile = '';           // 落到真实磁盘的 mcp.js（包内 app.asar 路径外部 Node 读不到）
    this.stats = { ok: 0, failed: 0, weclaw: 0, center: 0, lastAt: 0 };
  }

  log(line) { try { this.logger?.log?.(`[w3-reader] ${line}`); } catch { /* 日志失败不影响取数 */ } }

  // ---- 本机接口：MCP 进程凭本会话的通行证回调（身份由通行证决定，不信请求头） ----
  async start() {
    if (this.bridge) return this;
    const { AssistantBridge } = require('../hub-assistant/bridge');
    const bridge = new AssistantBridge(request => this.invoke(request), { resolveIdentity: auth => this.identityOf(auth) });
    try { await bridge.start(); } catch (error) { try { bridge.close(); } catch { /* 没起来 */ } throw error; }
    try {
      const dir = path.dirname(this.endpointFile);
      fs.mkdirSync(dir, { recursive: true });
      atomicWrite(this.endpointFile, JSON.stringify({ url: bridge.url }));
      // 外部 Node（如 DSH 的 MCP 客户端）会先检查 args[0] 存在：包内 app.asar 里的路径它看不到，所以落一份到数据目录。
      const mcp = path.join(dir, 'mcp.js');
      atomicWrite(mcp, fs.readFileSync(path.join(__dirname, 'mcp.js')));
      this.mcpFile = mcp;
    } catch (error) { try { bridge.close(); } catch { /* 已关 */ } throw error; }
    this.bridge = bridge;
    return this;
  }
  close() { try { this.bridge?.close(); } catch { /* 已关 */ } this.bridge = null; try { fs.rmSync(this.endpointFile, { force: true }); } catch { /* 留着也无害：口令随进程失效 */ } }

  // 通行证 → 会话编号：格式合格后逐个恒定时间比对（最多 MAP_MAX 张）。
  identityOf(auth) {
    const m = /^Bearer ([a-f0-9]{48})$/.exec(String(auth || ''));
    if (!m) return null;
    const given = Buffer.from(m[1]);
    let owner = null;
    for (const [pass, sid] of this.passes) if (timingSafeEqual(Buffer.from(pass), given)) owner = sid;
    return owner;
  }

  passFor(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of this.passes) if (owner === id) return pass;
    const pass = randomBytes(24).toString('hex');
    this.passes.set(pass, id);
    trimMap(this.passes);
    return pass;
  }

  // 会话关闭或作废时收回通行证与限流记录（MCP 进程再来就 403）。
  revokeSession(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of [...this.passes]) if (owner === id) this.passes.delete(pass);
    this.calls.delete(id);
  }

  mcpEntry(sessionId) {
    const script = this.mcpFile && fs.existsSync(this.mcpFile) ? this.mcpFile : path.join(__dirname, 'mcp.js');
    return { name: 'w3_reader', acp: true, command: this.nodeExecutable, args: [script],
      env: { ELECTRON_RUN_AS_NODE: '1', HUB_W3_READER_ENDPOINT: this.endpointFile, HUB_W3_READER_PASS: this.passFor(sessionId) } };
  }

  // session-manager 的额外 MCP 提供者：在已有计划上追加本条，不替换别人的。
  sessionPlan(request, earlierPlan = null) {
    if (!this.bridge || !eligibleSession(request)) return earlierPlan;
    if (!mountableNow(this.mountWhen)) return earlierPlan;
    // 前序提供者回 {}（没有 mcp 也没有 env）＝「这个会话不挂任何 MCP」（如公司 AI 任务、公司助理认领的托管会话），照办。
    if (earlierPlan && typeof earlierPlan === 'object' && !earlierPlan.mcp && !earlierPlan.env) return earlierPlan;
    const id = request?.opts?.id || request?.id;
    if (!id) return earlierPlan;
    const earlier = earlierPlan?.mcp ? (Array.isArray(earlierPlan.mcp) ? earlierPlan.mcp : [earlierPlan.mcp]) : [];
    if (earlier.some(e => e?.name === 'w3_reader')) return earlierPlan;
    return { ...(earlierPlan || {}), mcp: [...earlier, this.mcpEntry(id)] };
  }

  async invoke(request = {}) {
    const name = String(request.name || '');
    const args = request.arguments || {};
    if (name === 'w3_read_page') return this.read({ url: args.url, maxChars: args.max_chars, offset: args.offset, callerSessionId: request.callerSessionId });
    if (name === 'w3_search') return this.search({ query: args.query, scope: args.scope, limit: args.limit, callerSessionId: request.callerSessionId });
    throw new Error('未知工具');
  }

  rateOk(sessionId) {
    const key = String(sessionId || '-');
    const t = this.now();
    const list = (this.calls.get(key) || []).filter(x => t - x < this.rateWindowMs);
    if (list.length >= this.rateMax) { this.calls.set(key, list); return false; }
    list.push(t);
    this.calls.delete(key);
    this.calls.set(key, list);
    trimMap(this.calls);
    return true;
  }

  // 读一个页面：{ ok, via, title, url, text, totalChars, truncated, tookMs } 或 { ok:false, code, message, needsLogin? }。不抛错。
  read({ url, maxChars, offset = 0, callerSessionId = '' } = {}) {
    const started = this.now();
    const checked = policy.checkUrl(url, safe(() => this.domain()) || '');
    if (!checked.ok) return Promise.resolve({ ok: false, code: checked.reason, message: checked.message });
    if (!this.rateOk(callerSessionId)) return Promise.resolve({ ok: false, code: 'rate-limited', message: `本会话 10 分钟内已读 ${this.rateMax} 次，请稍后再读，或换更具体的页面地址` });
    const deadline = started + this.totalMs;
    const run = () => (this.now() - started > this.queueMaxMs
      ? { ok: false, code: 'busy', message: '别的会话正在读页面，排队超过 25 秒：请稍后再试', tookMs: this.now() - started }
      : this.readNow(checked.url, { maxChars, offset }, started, deadline));
    const p = this.queue.then(run, run);
    this.queue = p.then(() => {}, () => {});
    return p;
  }

  async readNow(url, page, started, deadline = started + this.totalMs) {
    const opt = { ...(typeof page === 'object' && page ? page : { maxChars: page }), article: url.includes('#') ? url : '' };
    let r;
    try { r = await this.viaWeclaw(url, opt, deadline) || await this.viaCenter(url, opt, deadline); }
    catch (error) { r = { ok: false, code: 'error', message: '读取出错：' + String(error?.message || error).slice(0, 120) }; }
    r.tookMs = this.now() - started;
    this.stats[r.ok ? 'ok' : 'failed'] += 1;
    if (r.ok) this.stats[r.via] = (this.stats[r.via] || 0) + 1;
    this.stats.lastAt = this.now();
    this.log(`${r.ok ? 'ok' : 'fail'} via=${r.via || '-'} code=${r.code || ''} ms=${r.tookMs}`);
    return r;
  }

  async viaWeclaw(url, opt, deadline = this.now() + this.totalMs) {
    const w = this.weclaw;
    // 站内路由要在浏览器中执行。普通网页请求不会把 # 后面的编号发给服务器。
    if (!w || opt.article || policy.looksLikeApi(url)) return null;
    let usable = false;
    try { usable = await w.usable(FEATURE); } catch { usable = false; }
    if (!usable) return null;
    const weclawMs = Math.min(WECLAW_TIMEOUT_MS, deadline - this.now() - MIN_CENTER_MS);
    if (weclawMs < 3000) return null;
    const got = await w.fetchPage(url, { format: 'html', timeoutMs: weclawMs });
    const domain = safe(() => this.domain()) || '';
    const finalUrl = String(got?.finalUrl || '') || url;
    // 跳出公司：直接拒，不记成败、不再让登录中心去同一个外站跑一趟。
    if (got?.ok && got.finalUrl && !policy.onCompanyHost(got.finalUrl, domain, { insecureTest: this.insecureTest })) {
      // 员工助手若把首页带回同站明文，整份结果丢弃。只把用户原来的 HTTPS 地址交给登录中心。
      const landed = safe(() => new URL(finalUrl));
      if (landed?.protocol === 'http:' && !landed.port && !landed.username && !landed.password &&
          landed.hostname === new URL(url).hostname && homeTarget(url, domain)) return null;
      return leftCompany();
    }
    const text = got?.ok ? policy.htmlToText(got.content) : '';
    if (!got?.ok) { w.fail(FEATURE, got?.message || got?.code || '没有内容'); return null; }
    // 仅有加载提示、空壳或无权页属于单个页面的状态，不影响员工助手读取其他网页。
    if (!text.trim()) return null;
    // 停在登录站、鉴权回调或带票据的页面：记一次失败，交给登录中心（它会按登录状态给出下一步）。
    if (policy.onAuthPage(finalUrl) || policy.looksLikeLoginText(text, finalUrl)) { w.fail(FEATURE, '停在登录页'); return null; }
    const notice = pageNotice(got.title, text, 'weclaw');
    if (notice?.code === 'no-access') return notice;
    if (notice) {
      if (notice.needsLogin) w.fail(FEATURE, '停在登录页');
      return null;
    }
    w.succeed(FEATURE);
    const { linksFromHtml } = require('../weclaw-fetch');
    const links = linksFromHtml(got.content).map(l => { try { return { text: l.text, href: new URL(l.href, finalUrl).toString() }; } catch { return null; } }).filter(Boolean);
    return pageResult('weclaw', { title: got.title, finalUrl, text, links }, domain, opt, this.insecureTest);
  }

  async viaCenter(url, opt, deadline = this.now() + this.totalMs) {
    const center = safe(() => this.center());
    if (!center || typeof center.withPage !== 'function' || typeof this.runInEdge !== 'function') {
      return { ok: false, code: 'unavailable', message: '这台电脑上没有可用的 w3 登录通道（w3 登录中心未启用，员工助手也不在线）' };
    }
    const domain = safe(() => this.domain()) || '';
    const timeoutMs = Math.min(this.centerTimeoutMs, deadline - this.now() - 5000);
    if (timeoutMs < MIN_CENTER_MS) return { ok: false, code: 'busy', message: '这次读取等得太久，已放弃：请稍后再试' };
    const signal = AbortSignal.timeout(Math.max(1000, deadline - this.now()));
    const home = readerHome(url, domain);
    const runOpts = ms => ({
      url: home?.target || url, readyUrl: readyPattern(domain, { insecureTest: this.insecureTest }), script: EXTRACT_SCRIPT,
      timeoutMs: ms, loginGraceMs: Math.min(CENTER_LOGIN_GRACE_MS, Math.max(5000, ms - 10000)), tag: 'hub-w3-reader', stopOnEvalFailure: false,
      accept: v => !!v && typeof v.text === 'string',
    });
    const r = await center.withPage({ feature: FEATURE, signal, readerHome: home?.upgrade }, async page => {
      const readSignal = home ? AbortSignal.any([home.signal, page.signal || signal]) : page.signal;
      const result = await this.runInEdge({ ...runOpts(timeoutMs), page, signal: readSignal });
      // 曾经过登录页时，执行器可能还带着登录提示。拦截明文跳转不代表登录已失效。
      if (home?.signal.aborted) return { ok: false, aborted: true, needsLogin: false, paused: !!result?.paused };
      return result;
    });
    if (home?.signal.aborted) {
      if (r?.paused || centerPaused(center)) return PAUSED_RESULT();
      return { ok: false, code: 'insecure-redirect', message: home.hint };
    }
    if (legacyFallbackOk(r)) {
      if (centerPaused(center)) return PAUSED_RESULT();
      const left = Math.min(this.centerTimeoutMs, deadline - this.now() - 5000);
      if (left < MIN_CENTER_MS) return { ok: false, code: 'busy', message: '这次读取等得太久，已放弃：请稍后再试' };
      this.log('center launch failed, falling back to legacy edge');
      const l = await this.runInEdge({ ...runOpts(left), signal });
      if (l?.ok && l.value) return pageResult('legacy', { title: l.value.title, finalUrl: l.value.href || url, text: l.value.text, links: l.value.links }, domain, opt, this.insecureTest);
      if (l?.needsLogin) return { ok: false, code: 'need-login', needsLogin: true, message: LEGACY_NEED_LOGIN };
      if (signal.aborted || l?.aborted) return { ok: false, code: 'timeout', message: '读取超时或被取消，请稍后重试' };
      return { ok: false, code: 'failed', message: ('w3 登录中心在这台电脑上用不了，改用本机 Edge 也没读出来：' + String(l?.error || '页面没有读出来')).slice(0, 200) + '。请稍后重试' };
    }
    if (r?.ok && r.value) return pageResult('center', { title: r.value.title, finalUrl: r.value.href || url, text: r.value.text, links: r.value.links }, domain, opt, this.insecureTest);
    if (r?.needsLogin) {
      if (r.paused || centerPaused(center)) return PAUSED_RESULT();
      // 3MS 首页有时单独跳到认证站，同一登录下的资料查询仍可用。保留本次失败，不自动改读其他页面。
      const message = url === 'https://3ms.' + domain.toLowerCase() + '/'
        ? '3MS 首页需要登录，未读到首页。要看首页，请在 HUB-H 右上角核对 W3 登录。若只想查资料，可按主题用 w3_search 查询 3ms，再打开有权限的文章。'
        : NEED_LOGIN;
      return { ok: false, code: 'need-login', needsLogin: true, message };
    }
    if (r?.busy) return { ok: false, code: 'busy', message: r.error || '正在登录 w3，请完成登录后重试' };
    if (r?.aborted) return { ok: false, code: 'timeout', message: '读取超时或被取消，请稍后重试' };
    return { ok: false, code: r?.unavailable ? 'unavailable' : 'failed', message: String(r?.error || '页面没有读出来').slice(0, 200) };
  }

  // 搜索公司内网：{ ok, via, scope, query, total, items:[{ title, url, snippet, source, date }], tookMs } 或 { ok:false, code, message, needsLogin? }。不抛错。
  search({ query, scope = 'all', limit = policy.SEARCH_LIMIT_DEFAULT, callerSessionId = '' } = {}) {
    const started = this.now();
    const checked = policy.checkSearchParams({ query, scope, limit });
    if (!checked.ok) return Promise.resolve({ ok: false, code: checked.reason, message: checked.message });
    const site = String(safe(() => this.domain()) || '').trim().toLowerCase().replace(/\.$/, '');
    if (!site || !site.includes('.')) {
      return Promise.resolve({ ok: false, code: 'no-domain', message: '还不知道公司域名：先在 HUB-H 里打开一次门户待办或帖子页，Hub 会自动记下' });
    }
    if (!this.rateOk(callerSessionId)) {
      return Promise.resolve({ ok: false, code: 'rate-limited', message: `本会话 10 分钟内已读/搜 ${this.rateMax} 次，请稍后再试` });
    }
    const deadline = started + this.totalMs;
    const run = () => (this.now() - started > this.queueMaxMs
      ? { ok: false, code: 'busy', message: '别的会话正在访问内网，排队超过 25 秒：请稍后再试', tookMs: this.now() - started }
      : this.searchNow(checked, site, started, deadline));
    const p = this.queue.then(run, run);
    this.queue = p.then(() => {}, () => {});
    return p;
  }

  async searchNow(checked, site, started, deadline = started + this.totalMs) {
    let r;
    try {
      r = await this.searchViaWeclaw(checked, site, deadline) || await this.searchViaCenter(checked, site, deadline);
    } catch (error) {
      r = { ok: false, code: 'error', message: '搜索出错：' + String(error?.message || error).slice(0, 120) };
    }
    r.tookMs = this.now() - started;
    this.stats[r.ok ? 'ok' : 'failed'] += 1;
    if (r.ok) this.stats[r.via] = (this.stats[r.via] || 0) + 1;
    this.stats.lastAt = this.now();
    this.log(`search ${r.ok ? 'ok' : 'fail'} via=${r.via || '-'} scope=${checked.scope} count=${Array.isArray(r.items) ? r.items.length : 0} code=${r.code || ''} ms=${r.tookMs}`);
    return r;
  }

  async searchViaWeclaw(checked, site, deadline = this.now() + this.totalMs) {
    if (this.weclawCli === false) return null;
    const leftForCli = Math.min(searchMod.WECLAW_CLI_TIMEOUT_MS, deadline - this.now() - MIN_CENTER_MS);
    if (leftForCli < 2000) return null;
    const opts = this.weclawCli && typeof this.weclawCli === 'object' ? this.weclawCli : {};
    const weclawInstall = opts.weclawInstall || (() => safe(() => require('../weclaw-link').findInstall()) || '');
    const r = await searchMod.searchViaWeclawCli({
      query: checked.query,
      scope: checked.scope,
      limit: checked.limit,
      domain: site,
      timeoutMs: leftForCli,
      insecureTest: this.insecureTest,
      weclawInstall,
      ...opts,
    });
    if (!r || !r.ok || !Array.isArray(r.items) || !r.items.length) return null;
    return { ok: true, via: 'weclaw-cli', scope: checked.scope, query: checked.query, total: r.items.length, items: r.items };
  }

  async searchViaCenter(checked, site, deadline = this.now() + this.totalMs) {
    const center = safe(() => this.center());
    if (!center || typeof center.withPage !== 'function' || typeof this.runInEdge !== 'function') {
      return { ok: false, code: 'unavailable', message: '这台电脑上没有可用的 w3 登录路径（w3 登录中心未启用，且未检测到员工助手 weclaw CLI）' };
    }
    const leftTotal = deadline - this.now() - 5000;
    if (leftTotal < MIN_CENTER_MS) return { ok: false, code: 'busy', message: '这次搜索等得太久，已放弃：请稍后再试' };
    const targets = searchMod.buildTargets(site);
    const readyRe = readyPattern(site, { insecureTest: this.insecureTest });
    const signal = AbortSignal.timeout(Math.max(1000, deadline - this.now()));

    const runStep = (page, url, script, capMs) => {
      const rem = Math.min(capMs, this.centerTimeoutMs, deadline - this.now() - 4000);
      if (rem < 4000) return Promise.resolve({ ok: false, aborted: true, error: '时间预算不足' });
      return this.runInEdge({
        url, readyUrl: readyRe, script, ...(page ? { page, signal: page.signal } : { signal }),
        timeoutMs: rem, loginGraceMs: Math.min(CENTER_LOGIN_GRACE_MS, Math.max(4000, rem - 8000)),
        tag: 'hub-w3-search', stopOnEvalFailure: false,
        accept: v => !!v && typeof v === 'object' && (v.ok === true || !!v.error),
      });
    };

    // page 为 null：#1870 退回旧路，每一步各起一次本机 Edge（复制登录态）。
    const steps = async page => {
      const { query, scope, limit } = checked;
      if (scope === 'wiki') {
        const w = await runStep(page, targets.wikiSearchPage, searchMod.buildWikiSearchScript({ query, limit, domain: site }), this.centerTimeoutMs);
        if (!w?.ok || !w.value?.ok) return w?.ok ? { ok: false, error: w.value?.error || 'Wiki 搜索没有返回结果' } : w;
        const items = policy.sanitizeSearchItems(w.value.items, site, limit, { insecureTest: this.insecureTest });
        return { ok: true, value: { items, total: Number(w.value.total) || items.length } };
      }

      if (scope === '3ms') {
        const primary = await runStep(page, targets.w3SearchPage, searchMod.buildW3SearchScript({ query, scope: '3ms', limit, domain: site }), Math.min(this.centerTimeoutMs, 35000));
        if (primary?.ok && primary.value?.ok) {
          const items = policy.sanitizeSearchItems(primary.value.items, site, limit, { insecureTest: this.insecureTest });
          if (items.length > 0 || deadline - this.now() < MIN_CENTER_MS + 4000) {
            return { ok: true, value: { items, total: Number(primary.value.total) || items.length } };
          }
        } else if (primary?.needsLogin || primary?.busy || primary?.aborted) {
          return primary;
        }
        const fb = await runStep(page, targets.ms3SearchPage, searchMod.build3msSearchScript({ query, limit, domain: site }), Math.min(this.centerTimeoutMs, 35000));
        if (!fb?.ok || !fb.value?.ok) return fb?.ok ? { ok: false, error: fb.value?.error || '3MS 搜索没有返回结果' } : fb;
        const items = policy.sanitizeSearchItems(fb.value.items, site, limit, { insecureTest: this.insecureTest });
        return { ok: true, value: { items, total: Number(fb.value.total) || items.length } };
      }

      // scope: w3 | term | all
      const w3Res = await runStep(page, targets.w3SearchPage, searchMod.buildW3SearchScript({ query, scope, limit, domain: site }), scope === 'all' ? Math.min(this.centerTimeoutMs, 36000) : this.centerTimeoutMs);
      if (!w3Res?.ok || !w3Res.value?.ok) {
        if (w3Res?.needsLogin || w3Res?.busy || w3Res?.aborted || scope !== 'all') {
          return w3Res?.ok ? { ok: false, error: w3Res.value?.error || 'W3 搜索没有返回结果' } : w3Res;
        }
      }
      const termRaw = Array.isArray(w3Res?.value?.termItems) ? w3Res.value.termItems : [];
      const primaryRaw = Array.isArray(w3Res?.value?.items) ? w3Res.value.items : [];
      let wikiRaw = [];
      let wikiTotal = 0;
      let partial = false;
      if (scope === 'all' && deadline - this.now() >= MIN_CENTER_MS + 4000) {
        const wikiRes = await runStep(page, targets.wikiSearchPage, searchMod.buildWikiSearchScript({ query, limit: Math.min(5, limit), domain: site }), 25000);
        if (wikiRes?.ok && wikiRes.value?.ok) {
          wikiRaw = Array.isArray(wikiRes.value.items) ? wikiRes.value.items : [];
          wikiTotal = Number(wikiRes.value.total) || wikiRaw.length;
        } else if (w3Res?.ok && w3Res.value?.ok) {
          partial = true;
        } else {
          return wikiRes?.ok ? { ok: false, error: wikiRes.value?.error || '内网搜索没有返回结果' } : wikiRes;
        }
      } else if (!w3Res?.ok || !w3Res.value?.ok) {
        return w3Res?.ok ? { ok: false, error: w3Res.value?.error || '内网搜索没有返回结果' } : w3Res;
      }
      const items = searchMod.mergeSearchResults(
        { term: termRaw, primary: primaryRaw, wiki: wikiRaw },
        site,
        limit,
        { insecureTest: this.insecureTest, termMax: scope === 'term' ? limit : 2 },
      );
      const total = (Number(w3Res?.value?.total) || 0) + wikiTotal;
      return { ok: true, value: { items, total: Math.max(total, items.length), ...(partial ? { partial: true } : {}) } };
    };

    let via = 'center';
    let r = await center.withPage({ feature: FEATURE, signal }, steps);
    if (legacyFallbackOk(r)) {
      if (centerPaused(center)) return PAUSED_RESULT();
      if (deadline - this.now() - 5000 < MIN_CENTER_MS) return { ok: false, code: 'busy', message: '这次搜索等得太久，已放弃：请稍后再试' };
      this.log('search center launch failed, falling back to legacy edge');
      via = 'legacy';
      try { r = await steps(null); } catch (error) { r = { ok: false, error: String(error?.message || error) }; }
      if (!r?.ok) {
        if (r?.needsLogin) return { ok: false, code: 'need-login', needsLogin: true, message: LEGACY_NEED_LOGIN };
        if (signal.aborted || r?.aborted) return { ok: false, code: 'timeout', message: '搜索超时或被取消，请稍后重试' };
        return { ok: false, code: 'failed', message: ('w3 登录中心在这台电脑上用不了，改用本机 Edge 也没搜出来：' + String(r?.error || '没有查到结果')).slice(0, 200) + '。请稍后重试' };
      }
    }

    if (r?.ok && r.value) {
      return {
        ok: true,
        via,
        scope: checked.scope,
        query: checked.query,
        total: r.value.total ?? r.value.items.length,
        items: r.value.items,
        ...(r.value.partial ? { partial: true } : {}),
      };
    }
    if (r?.needsLogin) return { ok: false, code: 'need-login', needsLogin: true, message: NEED_LOGIN };
    if (r?.busy) return { ok: false, code: 'busy', message: r.error || '正在登录 w3，请完成登录后重试' };
    if (r?.aborted) return { ok: false, code: 'timeout', message: '搜索超时或被取消，请稍后重试' };
    return { ok: false, code: r?.unavailable ? 'unavailable' : 'failed', message: String(r?.error || '没有查到结果').slice(0, 200) };
  }

  status() { return { listening: !!this.bridge?.url, ...this.stats }; }
}

// 只识别整页都是提示的短文本。正文可能正在讲解“忘记密码”或“Access denied”。
function pageNotice(title, text, via) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (body.length > 160) return null;
  const s = body.replace(/[\s，,。.！!…:：|·]+/g, '');
  if (!body || /^(?:(?:页面|内容|数据)?(?:正在)?加载中?(?:请稍[候后等])?|(?:pleasewait)?loading(?:pleasewait)?)$/i.test(s)) {
    return { ok: false, code: 'empty-page', message: '网页只有加载提示或空白，还没读到正文。可用标题搜索正文链接，或稍后重试' };
  }
  if (/^(?:403)?(?:accessdenied|forbidden|(?:您)?(?:暂?无权(?:限)?|没有权限)(?:访问|查看)?(?:此|本|这[个篇]?|该)?(?:页面|网页|文档|文章|内容|资源)?(?:申请权限|申请访问)?)$/i.test(s)) {
    return { ok: false, code: 'no-access', message: '网页提示当前账号无权查看。请向页面所有者申请权限，获准后再读' };
  }
  if (/^(?:请先登录|请登录后(?:访问|查看)|登录已过期请重新登录|(?:扫码登录|[帐账]号登录)(?:忘记密码)?)$/.test(s)
    || (/^(?:登录|用户登录|sign in|login)$/i.test(String(title || '').trim()) && /登录|忘记密码|sign in/i.test(body))) {
    return { ok: false, code: 'need-login', needsLogin: true, message: via === 'legacy' ? LEGACY_NEED_LOGIN : NEED_LOGIN };
  }
  return null;
}

// 成功结果：正文按 offset / max_chars 分页，附同公司正文链接摘要；最终落脚页出了公司或是登录、鉴权页的不回正文。
function pageResult(via, { title, finalUrl, text, links }, domain, opt, insecureTest = false) {
  if (!policy.onCompanyHost(finalUrl, domain, { insecureTest })) return leftCompany();
  if (policy.onAuthPage(finalUrl)) return { ok: false, code: 'need-login', needsLogin: true, message: via === 'legacy' ? LEGACY_NEED_LOGIN : NEED_LOGIN };
  const notice = pageNotice(title, text, via);
  if (notice) return notice;
  const landed = policy.checkUrl(finalUrl, domain);
  if (opt.article && (!landed.ok || landed.url !== opt.article)) {
    return { ok: false, code: 'route-lost', message: '打开后没有定位到指定文章。请用标题搜索正文链接，或在浏览器确认分享地址' };
  }
  return { ok: true, via, title: title || '', url: landed.ok ? landed.url : policy.withoutHash(finalUrl), ...policy.tidyText(text, opt.maxChars, opt.offset), links: policy.companyLinks(links, domain) };
}

function trimMap(map) { while (map.size > MAP_MAX) map.delete(map.keys().next().value); }

// 原子写：随机后缀的临时文件 + 改名（多个实例或重启时不互相拼坏）。
function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.renameSync(tmp, file); } catch (error) { try { fs.rmSync(tmp, { force: true }); } catch { /* 留下的临时文件无害 */ } throw error; }
}

function safe(fn) { try { return fn(); } catch { return null; } }

module.exports = { W3Reader, EXTRACT_SCRIPT, readyPattern, eligibleSession, FEATURE };
