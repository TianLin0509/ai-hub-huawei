'use strict';
const { checkTarget, checkMcp, snapshotMcp, skillEntry } = require('./target-check');
// 超级技能广场 · 第三层「全公司官方市场按需下潜」（2026-12-09）：
//   1. 目录：借 w3 登录中心的临时无头页面（main/w3-login-center.js withPage）打开官方市场，在同源页面里调只读查询接口
//      （全站统计 / 技能查询 / MCP 查询），只取名字、发布方、真实下载量和一句说明；结果按场景缓存到数据目录，断网时回退缓存与精选。
//   2. 安装：本机有官方命令行 agentcenter（agc）就直接后台调 `agc skill add <id> --client <client> -g -f`；
//      没有就用 npm 从内网源装官方命令行（NODE_USE_SYSTEM_CA=1 走系统证书库，不改 npm 全局 strict-ssl），装好立即装技能。
// 市场域名不写死：由公司域名（core/company-domain）动态拼 agent.<域名>。所有子进程 windowsHide。
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const scenes = require('./scenes');
const compat = require('./compat-rewrite');
const { networkError, pageFailure, openMarketPage } = require('./market-page');

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CACHE_FILE = 'skill-plaza-cloud-cache.json';
const STATS_TTL_MS = 6 * 3600 * 1000;
const LIST_TTL_MS = 3600 * 1000;
const SEARCH_TTL_MS = 10 * 60 * 1000;
const AGC_TIMEOUT_MS = 180000;
const NPM_TIMEOUT_MS = 300000;
// 官方命令行（cli add）要下载再 npm 全局安装，实测超过 4 分钟（#2677）。
const AGC_CLI_TIMEOUT_MS = 600000;
const MAX_Q = 40;
// 搜索结果内存缓存上限：合计 ≤200 张精简卡片、≤256 KB，超了按最久未用先淘汰（LRU）
const MEM_MAX_ITEMS = 200;
const MEM_MAX_BYTES = 256 * 1024;

// 场景 → 官方市场检索词（场景页「看更多官方精品」时用）。
const SCENE_QUERIES = Object.freeze({ office: '办公', dev: '代码检视', knowledge: 'wiki', pro: '无线', connectors: '' });

function marketOrigin(domain) {
  const d = String(domain || '').trim().toLowerCase();
  return DOMAIN_RE.test(d) ? `https://agent.${d}` : '';
}
function cleanQuery(q) { return String(q || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_Q); }
const oneLine = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 官方接口的一条 → 广场卡片（只留展示要的字段，说明截到 90 字）。 */
function toItem(raw, kind) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.skillId || raw.mcpId || raw.extensionId || raw.cliId || raw.name || '').trim();
  if (!scenes.validAgcId(id)) return null;
  const downloads = Number(raw.downloadCount ?? raw.downloadNum ?? raw.installCount) || 0;
  const cert = (Array.isArray(raw.certificationTypeList) ? raw.certificationTypeList : []).map(String);
  const item = {
    id: `cloud:${kind}:${id}`, source: 'cloud', kind, cloudKind: kind, cloudId: id, name: id, displayName: oneLine(raw.displayName || raw.name || id, 60),
    description: oneLine(raw.latestDescription || raw.description, 90), use: 'ok', deps: [], installedIn: [], companyOnly: false,
    ...(downloads > 0 ? { downloads } : {}),
    ...(raw.publisher ? { author: oneLine(raw.publisher, 30) } : {}),
    ...(cert.some(c => /company|公司认证/i.test(c)) ? { cert: 'company' } : {}),
  };
  item.scene = kind === 'mcp' || kind === 'cli' ? 'connectors' : scenes.classifyScene(item);
  return item;
}

/**
 * 在官方市场同源页面里执行的只读脚本（请求体全由 JSON.stringify 生成，检索词不会拼进代码）。
 * csrf：官方前端自己请求时带的 X-CSRF-TOKEN（绿区真机 12-09 实测：不带这个头，接口回 200 但 data 为空）。
 */
function pageScript(plan, csrfToken = '') {
  return `(async () => {
    const plan = ${JSON.stringify(plan)};
    const csrf = ${JSON.stringify(String(csrfToken || ''))} || ((() => { const raw = (document.cookie.match(/(?:^|;\\s*)(?:XSRF-TOKEN|csrf[-_]?token|X-CSRF-TOKEN)=([^;]+)/i) || [])[1] || ''; try { return raw ? decodeURIComponent(raw) : ''; } catch { return raw; } })());
    const headers = { 'Content-Type': 'application/json', language: 'zh', ...(csrf ? { 'X-CSRF-TOKEN': csrf } : {}) };
    const call = async r => {
      try {
        const res = await fetch(r.url, r.body ? { method: 'POST', credentials: 'include', redirect: 'manual', headers, body: JSON.stringify(r.body) } : { credentials: 'include', redirect: 'manual', headers });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) return { key: r.key, status: res.status || 302, login: true };
        const ct = res.headers.get('content-type') || '';
        if (res.status === 401) return { key: r.key, status: res.status, login: true };
        if (!ct.includes('json')) return { key: r.key, status: res.status, error: '官方市场未返回目录' };
        const j = await res.json();
        const d = j && j.data;
        if (r.kind === 'stats') return { key: r.key, status: res.status, stats: d && typeof d === 'object' ? { assetCount: d.assetCount, userCount: d.userCount, downloadCount: d.downloadCount, statDate: d.statDate } : null };
        const list = d && (d.data || d.list || d.records);
        if (!Array.isArray(list)) return { key: r.key, status: res.status, error: '没有收到目录' };
        return { key: r.key, status: res.status, page: d.pageNum, size: d.pageSize, total: d.total == null || d.total === '' ? null : Number(d.total), rows: list.slice(0, r.take || 30).map(x => x && ({
          skillId: x.skillId, mcpId: x.mcpId, extensionId: x.extensionId, cliId: x.cliId, name: x.name, displayName: x.displayName,
          publisher: x.publisher, downloadCount: x.downloadCount, downloadNum: x.downloadNum,
          certificationTypeList: x.certificationTypeList, latestDescription: String(x.latestDescription || x.description || '').slice(0, 120) })) };
      } catch (e) { return { key: r.key, error: String(e && e.message || e).slice(0, 80) }; }
    };
    return JSON.stringify({ host: location.host, results: await Promise.all(plan.map(call)) });
  })()`;
}

/** 拼一次要查的请求（全站统计 / 技能 / MCP）。 */
function buildPlan({ stats = false, query = '', skills = 0, mcps = 0, page = 1 } = {}) {
  const q = cleanQuery(query);
  const plan = [];
  if (stats) plan.push({ key: 'stats', kind: 'stats', url: '/mcpService/internal/overview/operationStats/v1/query' });
  if (skills > 0) plan.push({ key: 'skills', kind: 'skill', take: skills, url: '/mcpService/internal/skills/v1/query',
    body: { pageNum: page, pageSize: skills, sortField: q ? 'RELEVANCE' : 'DOWNLOAD_COUNT', sortOrder: 'DESC', ...(q ? { keyWord: q, keyword: q, searchKey: q } : {}) } });
  // MCP 接口不认检索词，按下载量每页取 60 再在本地按关键词筛。
  if (mcps > 0) plan.push({ key: 'mcps', kind: 'mcp', take: 60, url: '/mcpService/v1/mcps/query',
    body: { pageNum: page, pageSize: 60, requiresTagsAndLogics: 1, sortedBy: ['downloadNum'], isDescending: [true] } });
  return plan;
}

class AgentCenterCloud {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {() => string} o.domain 公司域名（company-domain.knownDomain）
   * @param {() => any} [o.center] w3 登录中心
   * @param {(origin:string, script:string, signal?:AbortSignal) => Promise<{ok:boolean,text?:string,needsLogin?:boolean,error?:string}>} [o.runInPage] 测试注入
   * @param {() => boolean} [o.enabled]
   */
  constructor(o = {}) {
    this.dataDir = o.dataDir || '';
    this.domainFn = o.domain || (() => '');
    this.centerFn = o.center || (() => null);
    this.enabledFn = o.enabled || (() => true);
    this.runInPageImpl = o.runInPage || null;
    this.now = o.now || Date.now;
    this.mem = new Map();
    this.inflight = new Map();
    this.log = o.log || (() => {});
  }
  origin() { return this.enabledFn() ? marketOrigin(this.domainFn()) : ''; }
  status() {
    if (!this.enabledFn()) return { enabled: false, reason: '这个版本没有开放官方市场' };
    if (!this.origin()) return { enabled: false, reason: '还不知道公司域名，暂时连不上官方市场' };
    return { enabled: true };
  }

  readCache() { try { return JSON.parse(fs.readFileSync(path.join(this.dataDir, CACHE_FILE), 'utf8')) || {}; } catch { return {}; } }
  writeCache(patch) {
    if (!this.dataDir) return;
    try {
      const next = { ...this.readCache(), ...patch };
      fs.mkdirSync(this.dataDir, { recursive: true });
      const file = path.join(this.dataDir, CACHE_FILE), tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, file);
    } catch { /* 缓存写不进去下次重查 */ }
  }

  async runInPage(plan, signal) {
    return this.withMarket(signal, read => read(plan));
  }

  async withMarket(signal, visit) {
    const origin = this.origin();
    if (this.runInPageImpl) return visit(plan => this.runInPageImpl(origin, pageScript(plan), signal));
    const center = this.centerFn();
    if (!center || typeof center.withPage !== 'function') return { ok: false, error: '公司 w3 登录还没准备好' };
    const host = new URL(origin).host;
    return center.withPage({ feature: 'skill-plaza-cloud', signal }, async page => {
      // 等官方前端自己发一次目录请求，记下它带的 X-CSRF-TOKEN（只在内存里用这一次）
      let csrf = '';
      const onEvent = m => {
        const r = m && m.method === 'Network.requestWillBeSent' && m.params && m.params.request;
        const reqUrl = String((r && r.url) || '');
        if (!r || !reqUrl.startsWith(origin + '/') || !/\/mcpService\//.test(reqUrl)) return;
        for (const [k, v] of Object.entries(r.headers || {})) if (/^x-csrf-token$/i.test(k) && v) csrf = String(v);
      };
      page.on(onEvent);
      try {
        await page.send('Network.enable', {}, 5000);
        const failure = await openMarketPage(page, origin + '/ai/skills', '官方市场', signal,
          { ready: () => !!csrf, now: this.now });
        if (failure) return failure;
      } finally { page.off(onEvent); }
      return visit(async plan => {
        if (signal?.aborted || page.closed) return { ok: false, error: '已停止同步' };
        const ev = await page.send('Runtime.evaluate', { expression: pageScript(plan, csrf), awaitPromise: true, returnByValue: true }, 20000);
        if (signal?.aborted || page.closed) return { ok: false, aborted: true };
        const text = String(ev?.result?.result?.value || '');
        let parsed = null; try { parsed = JSON.parse(text); } catch { parsed = null; }
        if (ev?.closed || ev?.timeout || ev?.error || !parsed) return networkError('官方市场');
        if (parsed.host !== host) return pageFailure('官方市场', origin, parsed.host);
        if (!Array.isArray(parsed.results)) return networkError('官方市场');
        if (parsed.results.every(r => r?.error && (!r.status || r.status >= 500))) return networkError('官方市场');
        return { ok: true, text };
      });
    });
  }

  /** 跑一组请求，同样的请求并发时只跑一次。返回 { ok, results:{key:..}, needsLogin, error }。 */
  async query(plan, signal) {
    const key = JSON.stringify(plan);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = (async () => {
      const r = await this.runInPage(plan, signal);
      if (!r || !r.ok) return { ok: false, needsLogin: !!r?.needsLogin, error: r?.needsLogin ? '需要先登录 w3，才能连通全公司官方市场' : (r?.error || '官方市场这次没连上') };
      let parsed; try { parsed = JSON.parse(r.text); } catch { return { ok: false, error: '官方市场返回的内容看不懂' }; }
      const results = {};
      for (const x of parsed.results || []) results[x.key] = x;
      if (Object.values(results).some(x => x.login)) return { ok: false, needsLogin: true, error: '需要先登录 w3，才能连通全公司官方市场' };
      return { ok: true, results };
    })().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  remember(key, value) {
    value.bytes = Buffer.byteLength(JSON.stringify(value.items || []));
    this.mem.delete(key);
    this.mem.set(key, value);
    const total = () => { let n = 0, b = 0; for (const v of this.mem.values()) { n += (v.items || []).length; b += v.bytes || 0; } return { n, b }; };
    for (let t = total(); (t.n > MEM_MAX_ITEMS || t.b > MEM_MAX_BYTES) && this.mem.size > 1; t = total()) this.mem.delete(this.mem.keys().next().value);
  }
  memStats() { let items = 0, bytes = 0; for (const v of this.mem.values()) { items += (v.items || []).length; bytes += v.bytes || 0; } return { entries: this.mem.size, items, bytes }; }

  /** 全站统计 + 首页精品（技能前 30、MCP 前 60）。断网或没登录时回退缓存。 */
  async overview({ refresh = false, signal } = {}) {
    const st = this.status();
    if (!st.enabled) return { ...st, items: [] };
    const cache = this.readCache();
    if (!refresh && cache.overview && this.now() - cache.overview.at < Math.min(STATS_TTL_MS, LIST_TTL_MS)) return { enabled: true, ...cache.overview, cached: true };
    const r = await this.query(buildPlan({ stats: true, skills: 30, mcps: 60 }), signal);
    if (!r.ok) {
      this.log('官方市场概览失败：' + r.error);
      if (cache.overview) return { enabled: true, ...cache.overview, stale: true, needsLogin: r.needsLogin, error: r.error };
      return { enabled: true, items: [], stats: null, needsLogin: r.needsLogin, error: r.error };
    }
    const stats = normStats(r.results.stats?.stats);
    const items = dedupeById([
      ...(r.results.skills?.rows || []).map(x => toItem(x, 'skill')),
      ...(r.results.mcps?.rows || []).slice(0, 30).map(x => toItem(x, 'mcp')),
    ].filter(Boolean));
    const overview = { at: this.now(), stats, items, skillTotal: r.results.skills?.total || 0, mcpTotal: r.results.mcps?.total || 0 };
    this.writeCache({ overview });
    return { enabled: true, ...overview };
  }

  /** 全库搜索：技能按相关度、MCP 前 60 本地筛。 */
  async search({ query, signal, page = 1, browse = false, scope = 'all' } = {}) {
    const st = this.status();
    if (!st.enabled) return { ...st, items: [] };
    const q = cleanQuery(query);
    if (!q && !browse) return { enabled: true, items: [], total: 0 };
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000 || !['skill', 'mcp', 'all'].includes(scope)) throw new Error('请从市场首页重新搜索');
    const memKey = 'q:' + page + ':' + scope + ':' + q.toLowerCase();
    const hit = this.mem.get(memKey);
    if (hit && this.now() - hit.at < SEARCH_TTL_MS) { this.mem.delete(memKey); this.mem.set(memKey, hit); return { enabled: true, ...hit, cached: true }; }
    const plan = buildPlan({ query: q, skills: scope === 'mcp' ? 0 : 30, mcps: scope === 'skill' ? 0 : 60, page });
    const r = await this.query(plan, signal);
    if (!r.ok) {
      // 断网回退：在缓存的首页精品里本地筛
      const cached = page > 1 ? [] : (this.readCache().overview?.items || []).filter(it => (scope === 'all' || it.kind === scope) && `${it.name} ${it.description}`.toLowerCase().includes(q.toLowerCase()));
      return { enabled: true, items: cached, total: cached.length, stale: true, needsLogin: r.needsLogin, error: r.error };
    }
    const words = q.toLowerCase().split(/\s+/);
    const mcps = (r.results.mcps?.rows || []).map(x => toItem(x, 'mcp')).filter(Boolean)
      .filter(it => words.every(w => `${it.name} ${it.description} ${it.author || ''}`.toLowerCase().includes(w)));
    const skills = (r.results.skills?.rows || []).map(x => toItem(x, 'skill')).filter(Boolean);
    const more = plan.filter(p => {
      const batch = r.results[p.key];
      return batch?.total ? page * p.take < batch.total : batch?.rows?.length === p.take;
    });
    const failed = plan.some(p => !Array.isArray(r.results[p.key]?.rows) || r.results[p.key].status >= 400);
    const out = { at: this.now(), items: dedupeById([...skills, ...mcps]), total: (r.results.skills?.total || 0) + mcps.length,
      pages: Math.max(...plan.map(p => Math.ceil((Number(r.results[p.key]?.total) || 0) / p.take))),
      nextScope: more.length === 2 ? 'all' : more[0]?.kind || '' };
    if (failed) return { enabled: true, ...out, error: '有一部分官方目录没有读到，请重试' };
    this.remember(memKey, out);
    return { enabled: true, ...out };
  }
}

/** 官方市场里同名技能可能有多个发布方：同一个编号只留下载量最高的一份。 */
function dedupeById(items) {
  const best = new Map();
  for (const it of items) if (it && (!best.has(it.id) || (it.downloads || 0) > (best.get(it.id).downloads || 0))) best.set(it.id, it);
  return [...best.values()];
}
function normStats(s) {
  if (!s || typeof s !== 'object') return null;
  const n = v => Number(String(v ?? '').replace(/[^0-9]/g, '')) || 0;
  const out = { assetCount: n(s.assetCount), userCount: n(s.userCount), downloadCount: n(s.downloadCount), statDate: oneLine(s.statDate, 12) };
  return out.assetCount > 0 ? out : null;
}

// ------------------------------------------------------------------ 官方命令行 agentcenter（agc）
// #1109（2026-12-11）：原来只看 Hub 启动时的 PATH 和 %APPDATA%\npm，Node 装完没重启 Hub、或用 nvm / fnm / volta 的同事会被误报「没有 Node.js」。
// 现在先看这两处（老用户结果不变），再看和 DSH、pi 同一份 Node 清单（core/harness-locator/node-pick：
// Hub 一键安装的 Node、注册表最新 PATH、Program Files、nvm、fnm、volta、scoop、CodeAgent 自带），npm.cmd 和全局装的 agentcenter 都在 node.exe 旁边。
function pathDirs(env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
  return [...new Set(dirs)];
}
/** 本机各处 node.exe 所在目录（按 DSH / pi 用的优先级）；定位中心不可用时退回 core/local-node 的清单。 */
function nodeDirs(env = process.env) {
  try {
    const locator = require('../harness-locator').get();
    const { nodeCandidates } = require('../harness-locator/node-pick');
    const ctx = locator.ctx(require('../harness-locator/specs').spec('pi'), locator.sameEnv(env) ? {} : { env });
    return nodeCandidates(ctx).map(c => path.dirname(c.file));
  } catch { /* 退回下面 */ }
  try { return require('../local-node').candidateDirs(env); } catch { return []; }
}
function findExe(names, { env = process.env, exists = fs.existsSync, platform = process.platform, extraDirs = null } = {}) {
  const exts = platform === 'win32' ? ['.cmd', '.exe', '.bat'] : [''];
  const look = dirs => {
    for (const dir of dirs) for (const n of names) for (const ext of exts) {
      const file = path.join(dir, n + ext);
      try { if (exists(file)) return file; } catch { /* 跳过 */ }
    }
    return '';
  };
  return look(pathDirs(env)) || (extraDirs ? look(typeof extraDirs === 'function' ? extraDirs(env) : extraDirs) : '');
}
function findAgc(opts = {}) {
  const names = ['agentcenter', 'agc'];
  const found = findExe(names, { extraDirs: nodeDirs, ...opts });
  if (found) return found;
  // npm -g 可写到独立前缀，安装完不会为当前 Hub 进程更新 PATH。
  const { env = process.env, platform = process.platform } = opts;
  const prefix = env.NPM_CONFIG_PREFIX || env.npm_config_prefix;
  if (!prefix || !path.isAbsolute(prefix) || /^[\\/]{2}/.test(prefix)) return '';
  const bin = platform === 'win32' ? prefix : path.join(prefix, 'bin');
  return findExe(names, { ...opts, env: {}, extraDirs: [bin] });
}
const findNpm = opts => findExe(['npm'], { extraDirs: nodeDirs, ...opts });
const NODE_SEARCHED = 'Hub 启动时的 PATH、注册表里最新的 PATH、C:\\Program Files\\nodejs、nvm、fnm、volta、scoop、CodeAgent 自带的、Hub 一键安装的 Node';
const NO_NODE_MSG = `这台电脑上没找到 Node.js（npm）。已找过：${NODE_SEARCHED}。请到公司软件中心装 Node.js LTS（装完不用重启 Hub），回来再点一次`;

/** PATH 上没有 node 时，把找到的 Node 目录补到子进程 PATH 最前面：全局装在 %APPDATA%\npm 的 agentcenter.cmd 要靠 PATH 找 node。 */
function nodeRunEnv(env = process.env, dir = null) {
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') || 'PATH';
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const onPath = String(env[key] || '').split(path.delimiter).filter(Boolean).some(d => { try { return fs.statSync(path.join(d, exe)).isFile(); } catch { return false; } });
  const nodeDir = onPath ? '' : (typeof dir === 'function' ? dir() : dir) || '';
  return nodeDir ? { ...env, [key]: nodeDir + path.delimiter + String(env[key] || '') } : { ...env };
}
/** 第一个有 node.exe 的目录（给 nodeRunEnv 用）。 */
function firstNodeDir(env = process.env) { return nodeDirs(env)[0] || ''; }

// 公司内网免代理（2026-12-22 用户反馈 504）：见 core/company-network-env.js 的 withNpmNoProxy。
const { npmrcNoProxy, withNpmNoProxy: withCompanyNoProxy } = require('../company-network-env');
// 代理或源服务器暂时不通（E502/E503/E504）：给人话，并自动再试一次。
function gatewayFailure(r) {
  if (!r || r.code === 0) return '';
  const text = [r.err, r.out].filter(Boolean).join('\n');
  return /\bE50[234]\b/.test(text) ? (/\bE50[234]\b/.exec(text)[0]) : /\b50[234]\b[^\n]{0,40}(?:Gateway|Service Unavailable)/i.test(text) ? 'E' + /\b(50[234])\b/.exec(text)[1] : '';
}
const gatewayMessage = code => `组件源暂时连不上（${code}：代理或源服务器没有响应，已自动重试一次）。若电脑上给 npm 配了外网代理，请确认公司内网地址不走代理，或稍后再试`;

/** Windows 上 .cmd 要经 cmd.exe 跑：参数全是白名单拼出来的，再挡一遍特殊字符。input 非空时标准输入可写（runCmd 写入后关闭），否则不给输入。 */
function launch(command, args, { env = process.env, spawnImpl = spawn, platform = process.platform, input = null } = {}) {
  if (/[\r\n"`$;&|<>%!?^]/.test(command)) throw new Error('命令路径包含不允许的字符');
  // 官方组件 --path 的值来自本机生成的暂存目录。仅这一个参数可含普通空格。
  // 启动 .cmd 时按单独一项引用；直接启动时交给 spawn 的参数数组处理。
  const argv = args.map((a, i) => {
    const staging = args[i - 1] === '--path' && path.isAbsolute(a) && /^market-download-[\w-]{6}$/.test(path.basename(a));
    if (/[\r\n"`$;&|<>%!?^]/.test(a) || (staging ? /[^\S ]/ : /\s/).test(a))
      throw new Error('命令参数包含不允许的字符');
    return staging && a.includes(' ') ? '"' + a + '"' : a;
  });
  const options = { env, windowsHide: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] };
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) return spawnImpl(command, args, options);
  return spawnImpl('cmd.exe', ['/d', '/s', '/c', `"call "${path.normalize(command)}" ${argv.join(' ')}"`], { ...options, windowsVerbatimArguments: true });
}
// signal：用户取消时结束整棵进程树，等它真的退出再返回（之后要清半成品）；5 秒还没退出也返回，并标 stuck。
function runCmd(command, args, { timeoutMs = AGC_TIMEOUT_MS, onAuthWait, signal, isCancelled: _c, ...opts } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve({ code: -1, out: '', err: '已取消' }); return; }
    let child, out = '', err = '', done = false;
    const finish = r => { if (done) return; done = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', onAbort); resolve(r); };
    let stopTimer = null;
    const kill = () => { try { if (process.platform === 'win32' && child.pid) execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {}); else child.kill(); } catch { /* 已退出 */ } };
    const onAbort = () => { kill(); stopTimer = setTimeout(() => finish({ code: -1, out, err: '已取消', stuck: true }), 5000); };
    try { child = launch(command, args, opts); } catch (e) { resolve({ code: -1, out: '', err: e.message }); return; }
    if (opts.input != null && child.stdin) { child.stdin.on('error', () => { /* 子进程没读就退出：EPIPE 不影响结果 */ }); child.stdin.end(opts.input); }
    child.stdout?.setEncoding?.('utf8'); child.stderr?.setEncoding?.('utf8');
    // 只识别明确的交互提示，跨块拼接。链接和命令输出不能进入进度事件。
    const checkAuth = text => {
      if (done || !onAuthWait) return;
      const plain = text.replace(/\x1b\[[0-9;]*m/g, '');
      if (!/等待(?:用户|您)?(?:在浏览器中?)?(?:完成)?(?:登录|授权)|(?:请在|请打开|已打开)浏览器[^\r\n]{0,36}(?:授权|登录)|打开后授权|waiting for (?:browser |user )?(?:authorization|authentication|login)\b/i.test(plain)) return;
      const notify = onAuthWait;
      onAuthWait = null;
      notify();
    };
    child.stdout?.on('data', c => { out = (out + c).slice(-64 * 1024); checkAuth(out); });
    child.stderr?.on('data', c => { err = (err + c).slice(-64 * 1024); checkAuth(err); });
    child.once('error', e => finish({ code: -1, out, err: e.message }));
    child.once('close', code => finish({ code, out, err }));
    const timer = setTimeout(() => {
      kill();
      finish({ code: -1, out, err: '超时' });
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
// Node 崩溃时末两行固定是「}」和「Node.js v24.x」，真正原因在前面（#2668）：有版本行、括号行、堆栈行这类噪声时，
// 跳过噪声优先取报错行；没有噪声的普通输出照旧取末两行。地址、主机名、路径换成占位，不把源地址和用户目录贴到界面。
// 崩溃处的源码行（如 Error.captureStackTrace(err);）也是噪声：只是调用语句，没有「: 消息」。
const NOISE_LINE = /^(?:[{}()[\]^,;]+|at\s.*|node:internal\b.*|Node\.js v\d.*|[\w$.]+\s*\([^:]*\)\s*;?)$/;
const hideAddr = t => t.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '<地址>')
  .replace(/(['"])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/)[^'"]*\1/g, '<路径>') // 带引号的完整路径（目录名可含空格）
  .replace(/(?:\b[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root)\/)(?:[^\\/'"；]*[\\/])*[^\s'"；]*/g, '<路径>')
  .replace(/(getaddrinfo\s+[A-Z_]+\s+)[^\s'"；]+/g, '$1<地址>')
  .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<地址>')
  .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z][a-z0-9-]*(?::\d+)?\b/gi, '<地址>'); // 三段以上的主机名
function shortReason(s) {
  const all = String(s || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const lines = all.filter(x => !NOISE_LINE.test(x));
  // 逐行去敏后再拼接：行尾的地址、路径不会连「；」和下一行的建议一起吞掉。
  if (lines.length === all.length) return lines.slice(-2).map(hideAddr).join('；').slice(0, 200);
  const hits = lines.filter(x => /error|ERR!|失败/i.test(x));
  let text = (hits.length ? hits.slice(0, 2) : lines.slice(-2)).map(hideAddr).join('；');
  const code = lines.map(x => x.match(/^code:\s*'([A-Z0-9_]+)'/)?.[1]).filter(Boolean).pop();
  if (code && !text.includes(code)) text += `（${code}）`;
  return text.slice(0, 200);
}
// 连接器（mcp）已装过再装，1.3.6 必问「是否进行差异性更新(保留本地设置的headers/env配置)」，--force 也不跳过（lib/mcp/add.js:67，
// inquirer 单选，光标默认停在第一项「是」）。后台装时送一个回车选默认项：照常更新且保留本地 headers/env；没装过时不提问，回车没人读。
// 其他类型不提问或已带 -f，标准输入保持关闭、行为不变。
const AGC_STDIN = Object.freeze({ mcp: '\n' });
// #2668：agentcenter 中途要在命令行里问一句（1.3.6 实测：连接器已装过再装，带 --force 也会问要不要更新），
// Hub 后台没有输入，新版 Node 报 readline was closed、旧版只留提问行。给白话原因和同一组参数的手动命令。
// cmd：本次实际调用的组件。装在 Hub 用户目录（不在 PATH 里）时传带引号的完整路径，否则用短名。
function askReason(r, args, cmd = 'agentcenter') {
  const text = `${r.err || ''}\n${r.out || ''}`.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const asked = text.split(/\r?\n/).map(x => x.trim().match(/^\?\s+(.+)$/)?.[1]).filter(Boolean).pop();
  const closed = /ERR_USE_AFTER_CLOSE|readline was closed/i.test(text);
  if (!asked && !closed) return '';
  // 只有行首问号、同时有明确的鉴权失败：按要登录处理，不说成要确认。
  if (!closed && /\b(401|403)\b|Unauthorized|未登录|请先登录/i.test(text)) return '';
  const q = asked ? hideAddr(asked.replace(/\s*\((?:Use\b[^)]*\)?|[YyNn]\/[YyNn]\))\s*$/, '').replace(/[：:]$/, '')).slice(0, 80) : '';
  return `官方市场组件要在命令行里确认一步${q ? `（它在问：${q}）` : ''}，Hub 在后台装没法回答。请打开命令行运行 ${cmd} ${args.join(' ')} 手动安装`;
}

/** npm 从内网源装官方命令行的参数（域名动态拼，不改全局 strict-ssl）。 */
function npmInstallArgs(domain) {
  const d = String(domain || '').toLowerCase();
  if (!DOMAIN_RE.test(d)) throw new Error('还不知道公司域名，没法从内网源安装官方市场组件');
  return ['install', '@aimarket/agentcenter', '-g', `--registry=http://mirrors.tools.${d}/npm`,
    `--@aimarket:registry=https://cmc.centralrepo.rnd.${d}/artifactory/api/npm/product_npm/`];
}

// npm 的末行通常只是日志位置。只取已知错误码，避免把用户目录、源地址或原始输出贴到界面。
function npmFailure({ err, out }) {
  const text = [err, out].filter(Boolean).join('\n').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const reason = text.match(/^\s*npm\s+(?:ERR!|error)\s+code\s+([A-Z0-9_]+)\b/im)?.[1].toUpperCase();
  return { text, reason };
}

// 只处理 npm 报告的安装文件写操作。启动程序、读取配置、下载、证书或缓存故障换安装位置没有用。
function installWriteDenied(result) {
  const { text, reason } = npmFailure(result);
  if (reason !== 'EPERM' && reason !== 'EACCES') return false;
  if (!/^\s*npm\s+(?:ERR!|error)\s+syscall\s+(?:mkdir|rename|unlink|rmdir|symlink|copyfile)\b/im.test(text)) return false;
  // 日志末行本来就含 npm-cache/_logs。只看实际报错的源和目标位置。
  const targets = text.split(/\r?\n/).filter(line => /^\s*npm\s+(?:ERR!|error)\s+(?:path|dest)\s+/i.test(line));
  return !targets.some(line => /(?:[\\/\s])(?:\.npmrc|_cacache|npm-cache)(?:[\\/\s]|$)/i.test(line));
}
function setupError(result) {
  const { err, code } = result;
  const gw = gatewayFailure(result);
  if (gw) return '官方市场组件没装上：' + gatewayMessage(gw);
  const { text, reason } = npmFailure(result);
  let message;
  switch (reason) {
    case 'ETIMEDOUT': case 'ESOCKETTIMEDOUT': case 'FETCH_TIMEOUT': case 'ERR_SOCKET_TIMEOUT':
      message = '下载超时，请检查公司网络后重试'; break;
    case 'ENOTFOUND': case 'EAI_AGAIN': case 'ECONNREFUSED': case 'ECONNRESET': case 'ENETUNREACH':
      message = '连不上组件源，请检查公司网络后重试'; break;
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': case 'SELF_SIGNED_CERT_IN_CHAIN': case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY': case 'CERT_HAS_EXPIRED':
      message = '组件源证书校验失败，请联系技术支持确认证书后重试'; break;
    case 'E401': case 'E403':
      message = '组件源拒绝访问，请确认下载权限后重试'; break;
    case 'E404':
      message = '组件源找不到安装包，请反馈此错误码'; break;
    case 'EPERM': case 'EACCES': case 'EBUSY':
      message = '无法写入安装文件，请确认目录可写、文件未被占用后重试'; break;
    case 'ENOSPC':
      message = '磁盘空间不足，请腾出空间后重试'; break;
    case 'ENOTCACHED':
      message = '离线缓存里没有安装包，请检查 npm 离线设置后重试'; break;
    case 'EBADENGINE':
      message = 'Node.js 或 npm 版本不兼容，请更新到受支持的版本后重试'; break;
    case 'EPROTO':
      message = '连接组件源时通信失败，请检查公司网络后重试'; break;
    case 'EINTEGRITY':
      message = '安装包校验失败，请重试，仍失败请反馈此错误码'; break;
    default:
      if (err === '超时') return '官方市场组件安装超时，请检查公司网络后重试';
      if (err === '命令路径包含不允许的字符') return 'npm 路径含不支持的字符，请在不含特殊字符的目录安装 Node.js 后重试';
      if (code === -1 && /\bENOENT\b/i.test(text)) return '找不到 npm 或系统命令行程序（ENOENT），请检查 Node.js 安装和系统路径后重试';
      if (code === -1) return '无法启动 npm，请确认 Node.js 能正常运行后重试';
      return '官方市场组件没装上（npm 退出码 ' + (Number.isInteger(code) ? code : '未知') + '），请重试，仍失败请反馈此提示';
  }
  return '官方市场组件没装上（' + reason + '），' + message;
}

function agcFailure(r, args, command) {
  const gw = gatewayFailure(r);
  if (gw) return gatewayMessage(gw);
  return askReason(r, args, command) ||
          (/\b(?:login|auth|401|403)\b|登录|授权超时|打开后授权/i.test([r.err, r.out].join(' ')) ? '官方市场要先登录：在命令行运行 agentcenter auth login 登录一次' : (shortReason(r.err || r.out) || `退出码 ${r.code}`));
}

class AgcInstaller {
  constructor(o = {}) {
    this.homeDir = o.homeDir;
    this.domainFn = o.domain || (() => '');
    this.env = o.env || process.env;
    this.run = o.run || runCmd;
    // 已有命令继续用。只有本组件安装成功的用户目录可复用，npm 失败遗留的命令不能当成装好了。
    this.userPrefix = o.dataDir && path.isAbsolute(o.dataDir) ? path.join(o.dataDir, 'tools', 'agentcenter') : '';
    this.readyFile = this.userPrefix && path.join(this.userPrefix, '.hub-ready');
    const globalAgc = o.findAgc || (() => findAgc({ env: this.env }));
    this.find = () => this.userCommand() || globalAgc();
    this.findNpm = o.findNpm || (() => findNpm({ env: this.env }));
    this.nodeDir = o.nodeDir || (() => firstNodeDir(this.env));
    // 刷新注册表里最新的 PATH（隐藏窗口，2 分钟内复用）：Node 刚装完、Hub 没重启也能找到。
    this.refreshNodeDirs = o.refreshNodeDirs || (async () => { try { await require('../harness-locator').get().refreshRegistry({ force: true }); } catch { /* 读不到就按已知目录找 */ } });
    this.fs = o.fs || fs;
    this.log = o.log || (() => {});
    this.compatEnv = o.compatEnv || (() => compat.probeEnv());
    this.netEnv = o.netEnv || (env => withCompanyNoProxy(env, { homeDir: this.homeDir, domain: this.domainFn(), fsImpl: this.fs }));
  }
  // 起 npm / agentcenter 子进程的环境：补 Node 目录、用系统证书、并入公司内网免代理表。
  childEnv() { return this.netEnv({ ...nodeRunEnv(this.env, this.nodeDir), NODE_USE_SYSTEM_CA: '1' }); }
  // 代理或源服务器回 E502/E503/E504 时自动再试一次（只一次，不改参数）。
  async runRetry(cmd, args, opts) {
    const r = await this.run(cmd, args, opts);
    const gw = gatewayFailure(r);
    if (!gw || opts?.isCancelled?.()) return r;
    this.log(`官方市场命令遇到 ${gw}，自动重试一次`);
    opts?.onRetry?.(gw);
    return this.run(cmd, args, opts);
  }
  // 官方技能装完后，每个落盘目录就地适配一次（先全部复制完再改，免得拿改过的正文去比对版本）
  adaptInstalled(id, installed, present) {
    const dirs = installed.map(x => present.find(t => t.id === x.target)?.dir).filter(Boolean).map(d => path.join(d, id));
    const summary = dirs.length ? compat.rewriteInstalled(dirs, this.compatEnv(), { fsImpl: this.fs, log: this.log }) : null;
    return summary ? { compat: summary } : {};
  }
  present() { return !!this.find(); }

  // 仅在用户点“去登录”后调用。由官方组件自己打开浏览器并保存凭据，不转发授权链接和命令输出。
  async login() {
    if (this.loginPending) return this.loginPending;
    const cmd = this.find();
    if (!cmd) throw new Error('找不到官方市场组件，请重新安装');
    this.loginPending = this.run(cmd, ['auth', 'login'], {
      env: this.childEnv(), timeoutMs: 90000,
    }).then(result => {
      if (result.code !== 0 || /授权超时|登录失败|授权失败/i.test(result.err + result.out)) throw new Error('登录未完成，请检查网络并在浏览器中完成授权');
      return { completed: true };
    }).finally(() => { this.loginPending = null; });
    return this.loginPending;
  }

  userCommand(installing = false) {
    if (!this.userPrefix) return '';
    try {
      if (!installing && (!this.fs.existsSync(this.readyFile) || this.fs.readFileSync(this.readyFile, 'utf8') !== 'ready')) return '';
      const bin = process.platform === 'win32' ? this.userPrefix : path.join(this.userPrefix, 'bin');
      return findExe(['agentcenter', 'agc'], { env: {}, extraDirs: [bin] });
    } catch { return ''; }
  }

  async installForUser(npm, args, env, timeoutMs) {
    // npm 的 prefix 仅对这次子进程生效，不改全局 npm 配置、PATH 或下载源。目录可带空格，不拼进命令行。
    const local = { ...env };
    for (const key of Object.keys(local)) if (key.toLowerCase() === 'npm_config_prefix') delete local[key];
    local.NPM_CONFIG_PREFIX = this.userPrefix;
    this.fs.mkdirSync(this.userPrefix, { recursive: true });
    this.fs.writeFileSync(this.readyFile, 'pending');
    const result = await this.runRetry(npm, args, { env: local, timeoutMs });
    if (result.code === 0 && this.userCommand(true)) this.fs.writeFileSync(this.readyFile, 'ready');
    return result;
  }

  // 技能广场和社区可同时安装不同技能。只共享组件准备，后续每个技能照常各自安装。
  setup() {
    if (!this.preparing) this.preparing = this.prepareComponent().finally(() => { this.preparing = null; });
    return this.preparing;
  }

  async prepareComponent() {
    await this.refreshNodeDirs();
    if (this.find()) return { ok: true };
    const npm = this.findNpm();
    if (!npm) return { ok: false, error: NO_NODE_MSG };
    let args; try { args = npmInstallArgs(this.domainFn()); } catch (e) { return { ok: false, error: e.message }; }
    const env = this.childEnv();
    const start = Date.now();
    let r = await this.runRetry(npm, args, { env, timeoutMs: NPM_TIMEOUT_MS });
    const remaining = NPM_TIMEOUT_MS - (Date.now() - start);
    if (r.code > 0 && remaining > 0 && this.userPrefix && !/[\r\n"\x60$;&|<>%!?^]/.test(this.userPrefix) && installWriteDenied(r)) {
      this.log('官方市场组件写入受限，改用当前用户的 Hub 目录');
      try { r = await this.installForUser(npm, args, env, remaining); }
      catch { return { ok: false, error: setupError(r) }; }
    }
    if (r.code !== 0) return { ok: false, error: setupError(r) };
    if (!this.find()) return { ok: false, error: '官方市场组件装好了，但还没找到 agentcenter 命令，请重启 Hub 后再试' };
    this.log('官方市场组件安装完成');
    return { ok: true };
  }

  /**
   * 装一个官方资产到本机已有的 AI：targets = [{id:'claude'|'codeagent'|'agents', present, dir}]。
   * 技能装进 Claude 后再复制一份到 .agents/skills，让 Codex / DSH / pi 也能用。
   */
  // abortable：这些目标的技能目录装前是空的，取消时可以结束命令并清掉半成品（service.js cloudInstall 判定）。
  async install({ kind, id, targets = [], abortable = [], onlyNew = false }, task) {
    const agc = this.find();
    const onAuthWait = task && (() => task.progress('请在浏览器完成官方市场授权，随后自动继续安装', 60));
    if (!agc) return { ok: false, needAgc: true, installed: [], skipped: [], error: '本机还没有官方市场组件（agentcenter）' };
    const present = targets.filter(t => t && t.present);
    const clients = [];
    for (const t of present) if (scenes.AGC_CLIENTS[t.id]) clients.push({ target: t.id, client: scenes.AGC_CLIENTS[t.id] });
    // 对话安装严格限定这一个工具。沿用共享目录的 --path 临时下载，再核对入口和实际目标。
    const scoped = onlyNew && kind === 'skill';
    const copies = present.filter(t => scoped || t.id === 'agents' || t.id === 'dsh');
    if ((scoped || !clients.length) && copies.length && kind === 'skill') {
      if (!scenes.validAgcId(id)) throw new Error('请重新选择技能');
      const tempRoot = this.fs.realpathSync.native(require('node:os').tmpdir());
      const staging = this.fs.mkdtempSync(path.join(tempRoot, 'market-download-'));
      try {
        task?.begin('正在下载官方技能', 60);
        const client = scoped && copies[0].id === 'codeagent' ? 'cac' : 'claudecode';
        const args = ['skill', 'add', id, '--client', client, '--path', staging, '-f'];
        const result = await this.runRetry(agc, args, { env: this.childEnv(), timeoutMs: AGC_TIMEOUT_MS, onAuthWait, signal: task?.signal, isCancelled: () => !!task?.cancelled }); // 下到临时目录，随时可中止
        const installed = [], skipped = [];
        const error = result.code === 0 ? '' : agcFailure(result, args, 'agentcenter');
        for (const dest of copies) {
          task?.progress('正在核对 ' + dest.label + ' 技能目录', 10);
          if (scoped) task?.check();
          const entry = { target: dest.id };
          const copied = task?.cancelled ? '已取消，未复制' : error || this.copyToAgents(id, dest.dir, staging, scoped, entry);
          if (copied === true) installed.push(entry);
          else skipped.push({ target: dest.id, reason: copied });
        }
        return { ok: installed.length > 0, installed, skipped, ...this.adaptInstalled(id, installed, present) };
      } finally {
        try { this.fs.rmSync(staging, { recursive: true, force: true }); }
        catch { this.log('隔离下载目录暂未清理，请检查临时目录权限'); }
      }
    }
    if (!clients.length) return { ok: false, installed: [], skipped: [], error: kind === 'skill' ? '这台电脑上没找到 Claude、CodeAgent、Codex 任何一家' : '连接器和命令行只能装进 Claude 或 CodeAgent，这台电脑上都没找到' };
    const installed = [], skipped = [];
    let claudeOk = false;
    let cliRun = null; // 命令行工具装一次全机可用，不分 Claude / CodeAgent（#2677）
    for (const c of clients) {
      if (task?.cancelled) {
        skipped.push({ target: c.target, reason: '已取消，未写入' });
        continue;
      }
      const label = c.target === 'claude' ? 'Claude Code' : 'CodeAgent';
      task?.begin(kind === 'cli' ? '正在下载并安装命令行工具' : '正在为 ' + label + ' 下载并写入配置', kind === 'cli' ? 300 : 60);
      const args = scenes.buildAgcArgs({ kind, id, client: c.client });
      // 连接器：装前记下各位置 mcpServers 的键和指纹（只在内存），装后只认这次新增或变化的、或原本就有的同名条目（#3076/#3057）
      const mcpBefore = kind === 'mcp' && this.homeDir ? snapshotMcp(this.fs, this.homeDir, present.find(t => t.id === c.target)) : null;
      const r = kind === 'cli' && cliRun ? cliRun : await this.runRetry(agc, args, { env: this.childEnv(), onAuthWait, ...(abortable.includes(c.target) ? { signal: task?.signal } : {}), isCancelled: () => !!task?.cancelled, timeoutMs: kind === 'cli' ? AGC_CLI_TIMEOUT_MS : AGC_TIMEOUT_MS, ...(AGC_STDIN[kind] ? { input: AGC_STDIN[kind] } : {}) });
      if (kind === 'cli') cliRun = r;
      if (r.code === 0) {
        task?.progress('正在核对 ' + label + ' 安装结果', 5);
        if (this.homeDir) {
          let reason;
          if (kind === 'mcp') {
            const checked = checkMcp(this.fs, this.homeDir, present.find(t => t.id === c.target), id, mcpBefore);
            reason = checked.reason;
            // 只记结构（查了哪几处、文件在不在、条目数变化、新增条目的字段名、是否自定义目录），不记键值、地址、参数、路径
            if (reason) this.log('连接器自检没通过 ' + JSON.stringify(checked.log));
          } else reason = checkTarget(this.fs, this.homeDir, present.find(t => t.id === c.target), kind, id);
          if (reason) { skipped.push({ target: c.target, reason }); continue; }
        }
        if (c.target === 'claude') claudeOk = true;
        installed.push({ target: c.target });
      }
      else if (task?.cancelled && abortable.includes(c.target)) skipped.push({ target: c.target, reason: '已取消，未写入', aborted: true, ...(r.stuck ? { stuck: true } : {}) });
      else {
        const reason = agcFailure(r, args, agc === this.userCommand() ? '"' + agc + '"' : 'agentcenter');
        skipped.push({ target: c.target, reason });
        if (reason.includes('官方市场要先登录')) {
          for (const rest of clients.slice(clients.indexOf(c) + 1)) skipped.push({ target: rest.target, reason: '等待登录' });
          break;
        }
      }
    }
    if (kind === 'skill') for (const x of installed) {
      const dir = present.find(t => t.id === x.target)?.dir;
      try { if (dir) compat.dropStaleBackups(path.join(dir, id), this.fs); } catch { this.log('上一版的改写备份没清掉'); }
    }
    if (kind === 'skill' && copies.length) {
      const codeagent = installed.some(x => x.target === 'codeagent') && present.find(t => t.id === 'codeagent');
      const source = claudeOk && this.homeDir ? path.join(this.homeDir, '.claude', 'skills') : codeagent?.dir;
      for (const dest of copies) {
        if (source && !task?.cancelled) task?.progress('正在写入并核对 ' + dest.label + ' 技能目录', 10);
        const entry = { target: dest.id };
        const copied = task?.cancelled ? '已取消，未复制' : !source ? '缺少可复制的技能文件' : this.copyToAgents(id, dest.dir, source, false, entry);
        if (copied === true) installed.push(entry);
        else skipped.push({ target: dest.id, reason: copied });
      }
    }
    this.log(`官方市场安装 ${kind}:${id} 成功 ${installed.length} 跳过 ${skipped.length}`);
    return { ok: installed.length > 0, installed, skipped, ...(kind === 'skill' ? this.adaptInstalled(id, installed, present) : {}) };
  }

  copyToAgents(id, agentsDir, sourceDir, onlyNew = false, entry = null) {
    if (!scenes.validAgcId(id) || !this.homeDir || !agentsDir) return '没找到目标技能目录';
    const base = sourceDir || path.join(this.homeDir, '.claude', 'skills');
    const from = path.join(base, id);
    const to = path.join(agentsDir, id);
    let stage;
    try {
      const { targetChainProblem } = require('./installer');
      if (targetChainProblem(this.fs, base, from) || targetChainProblem(this.fs, agentsDir, to)) return '技能路径包含链接或目标异常，未复制';
      if (!skillEntry(this.fs, from)) return '官方命令行没有写入有效技能文件，请重新扫描';
      if (this.fs.existsSync(to)) {
        if (onlyNew) return '目标已有同名目录，保留原文件';
        if (!skillEntry(this.fs, to)) return '共享技能目录已有同名内容，未覆盖，请检查 SKILL.md';
        if (!compat.sameOriginal(from, to, this.fs)) return '共享目录已有不同版本，已保留原文件，请先检查';
        return true;
      }
      this.fs.mkdirSync(agentsDir, { recursive: true });
      stage = this.fs.mkdtempSync(path.join(path.dirname(agentsDir), '.market-stage-'));
      // mkdtempSync 已建好外层临时目录；Node 24.22+ 在目标目录已存在时对 force:false + errorOnExist:true 会报 EEXIST，
      // 因此把技能复制到外层临时目录内尚不存在的子目录，核对后再原子改名到目标位置，finally 清理外层空目录。
      const staged = path.join(stage, 'skill');
      this.fs.cpSync(from, staged, { recursive: true, force: false, errorOnExist: true, filter: file => {
        const st = this.fs.lstatSync(file);
        if (!st.isDirectory() && !st.isFile()) throw new Error('技能包中包含链接或特殊文件');
        return true;
      } });
      if (!skillEntry(this.fs, staged)) return '未找到完整的共享技能，请检查文件后重试';
      if (entry?.target === 'dsh') {
        const dshName = require('./dsh-target').adaptStagedName(staged, id, this.fs);
        if (dshName) entry.dshName = dshName;
      }
      this.fs.renameSync(staged, to);
      return true;
    } catch (e) { return '复制技能失败：' + shortReason(e.message); }
    finally { if (stage) try { this.fs.rmSync(stage, { recursive: true, force: true }); } catch { /* 不影响原目录 */ } }
  }
}

module.exports = { AgentCenterCloud, AgcInstaller, marketOrigin, buildPlan, pageScript, toItem, normStats, cleanQuery, npmInstallArgs, findExe, findAgc, findNpm, nodeDirs, nodeRunEnv, launch, runCmd, SCENE_QUERIES, CACHE_FILE, npmrcNoProxy, withCompanyNoProxy, gatewayFailure };
