'use strict';
// 公司版「帖子」服务（原「论坛」，2026-10-18；2026-11-12 加公司发文）：每天同步公司发文、稼先社区、心声社区，附 AI 摘要。数据只留在这台电脑。
//         不行再用 Hub 自己的隐藏窗口；哪条通了记下来，下次先走它。进站一律先过公司统一登录入口（sites.entryUrl）。
//   发文：白天每隔一段时间（默认 60 分钟）只重看公司发文，有新的就发一条提醒（桌宠或通知卡）。
//   取数：Hub 自己的隐藏浏览器窗口打开两站首页（main/company-forum-browser.js），截下页面取数据的 JSON 响应和帖子链接，
//         按 extract.js 认出各排行榜；再打开排在前面的帖子读正文摘录。登录状态存在 Hub 自己的浏览器分区里，
//         没登录时页面上点「登录」弹出同一分区的窗口，登录一次以后都能用。
//         回来的每条都要指回真实帖子编号（summary.js），指不回的删掉。
//   定时：工作日到点（默认 08:30）同步一次；打开帖子页时当天还没有就当场同步；可手动刷新。历史留 7 天。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const S = require('./sites');
const R = require('./replies');
const X = require('./extract');
const M = require('./summary');

const PURPOSE = 'company-forum';
const DEFAULT_SETTINGS = Object.freeze({ enabled: true, syncTime: '08:30', workdays: [1, 2, 3, 4, 5], domain: '', perList: 20, summarize: 10, docsEveryMin: 60, docsNotify: true, keepDays: 365, replyPosts: 20 });
const INSTRUCTIONS = [
  '你在公司电脑上帮我整理公司发文和内部论坛（稼先社区、心声社区）今天的内容。请遵守：',
  '1. 只依据提问里给出的帖子标题和正文摘录写，不调用工具、不访问网络、不在当前目录以外写文件。',
  '2. 每条看点和摘要都写清依据的帖子编号（P1、P2……），不编造帖子里没有的内容。',
  '3. 按提问要求只输出 JSON。',
].join('\n');
const JOB_TIMEOUT_MS = 10 * 60000;
const EXCERPT_CHARS = 3000;
// 存档保留天数（2026-12-11 头版第 1 期）：默认 365 天，设置里可改 30 / 90 / 365 / 永久（0）。
// 旧版写死 7 天；升级后设置里没有这一项就取默认 365，不会删掉任何已有存档。
const KEEP_CHOICES = [30, 90, 365, 0];
const SEEN_KEEP = 600;
const ROUTE_NAME = { edge: 'Edge', hub: 'Hub 窗口', weclaw: '员工助手' };
const pad = n => String(n).padStart(2, '0');
const dayKey = (at = Date.now()) => { const d = new Date(at); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const minutesOf = hhmm => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const short = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

// 部门 API key 会话的网关报错（限流、5xx 等）稳定 8 秒仍没回答就收场，不空等到超时（core/feature-agent-session-failure.js）。
function failuresFor(self) { return (self.launchFailures ||= require('../feature-agent-session-failure').createReader(self.deps, { settleMs: 8000 })); }
// 常驻会话复用：本轮发问前最后一条接口报错的编号，作为本轮的基线。
function apiErrorId(self, id) {
  const meta = id && (self.deps.getSession?.(id) || self.deps.getSessionMetadata?.(id));
  try { return (self.deps.readTurnApiError ? self.deps.readTurnApiError(meta || {}) : require('../company-assistant/turn-api-error').lastApiError(meta?.transcriptPath))?.id || null; } catch { return null; }
}

const FETCH_FAIL_KEEP = new Set(['已退出 w3 登录，不取跟帖', '没有可用的浏览器通道', '没取到']);
// 页面脚本传回的报错只存固定类别（复审 P0）：接口返回的原文（JSON 解析报错片段、业务状态里的详情）可能带姓名工号，不落盘。
function errorKind(x) {
  const m = String(x || '');
  const http = /^HTTP (\d{3})$/.exec(m);
  if (http) return 'HTTP ' + http[1];
  if (/abort/i.test(m)) return '超时';
  const st = /^status(?: (\d{1,5}))?$/.exec(m);   // 业务码只留 1–5 位数字（6 位以上像工号，不留）
  if (st) return st[1] ? '接口报错 ' + st[1] : '接口报错';
  if (/JSON|Unexpected|token/i.test(m)) return '返回格式不对';
  return '其他错误';
}

class CompanyForum {
  constructor(deps) {
    this.deps = deps;
    this.now = deps.now || (() => Date.now());
    this.dir = path.join(deps.dataDir, 'company-forum');
    this.workspace = require('../work-file-root').directory('forum-workspace', path.join(this.dir, 'workspace'));
    this.job = null;
    this.syncing = null;
    this.pendingLoginSites = new Set();
    this.progress = '';
    this.syncError = '';
    this.logins = {};
    this.loginErrors = {};
    this.timers = [];
  }

  // ---- 本地文件（只在这台电脑的 Hub 数据目录里） ----
  file(name) { return path.join(this.dir, name); }
  read(name, fallback) { try { return JSON.parse(fs.readFileSync(this.file(name), 'utf8')); } catch { return fallback; } }
  write(name, value) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.file(name) + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, /^replies-/.test(name) ? JSON.stringify(value) : JSON.stringify(value, null, 1), 'utf8');
    fs.renameSync(tmp, this.file(name));
    const m = /^(?:forum|replies)-(\d{4}-\d\d-\d\d)\.json$/.exec(name);
    if (m) this.archiveChanged(m[1]);
  }
  // 存档变了（写入或删掉某天）：头版的内存缓存作废，status 带出的 archiveVer 变化让页面重排（复审 P1-3 / P2-1）。
  archiveChanged(day) {
    this.archiveVer = (this.archiveVer || 0) + 1;
    if (this.fpCache) { this.fpCache.snaps.delete(day); this.fpCache.pages.clear(); this.fpCache.list = null; }
  }
  settings() { return { ...DEFAULT_SETTINGS, ...this.read('settings.json', {}) }; }
  setSettings(patch = {}) {
    // 保留天数会触发删档，入参从严：只认 0（永久）或 7–3650 的整数，别的一律拒绝、什么都不改（复审 P1-1）。
    let keepNext = null;
    if ('keepDays' in patch) {
      const v = patch.keepDays, n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
      if (!Number.isInteger(n) || !(n === 0 || (n >= 7 && n <= 3650))) throw new Error('存档保留天数只能是 0（永久）或 7–3650 天');
      keepNext = n;
    }
    const next = { ...this.settings() };
    if ('enabled' in patch) next.enabled = !!patch.enabled;
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(patch.syncTime || ''))) next.syncTime = String(patch.syncTime);
    if (Array.isArray(patch.workdays)) next.workdays = [...new Set(patch.workdays.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))];
    if ('domain' in patch) { const d = S.normalizeDomain(patch.domain); if (patch.domain && !d) throw new Error('域名格式不对，例如 corp.example.com'); next.domain = d; }
    if ('docsNotify' in patch) next.docsNotify = !!patch.docsNotify;
    if ('docsEveryMin' in patch && Number.isFinite(Number(patch.docsEveryMin))) { const n = Math.round(Number(patch.docsEveryMin)); next.docsEveryMin = n <= 0 ? 0 : Math.min(240, Math.max(15, n)); }
    const keepWas = next.keepDays;
    if (keepNext !== null) next.keepDays = keepNext;
    for (const [k, lo, hi] of [['perList', 5, 30], ['summarize', 0, 20], ['replyPosts', 0, 40]]) if (k in patch && Number.isFinite(Number(patch[k]))) next[k] = Math.min(hi, Math.max(lo, Math.round(Number(patch[k]))));
    this.write('settings.json', next);
    if (next.keepDays !== keepWas) this.pruning = this.prune();
    this.changed();
    return next;
  }
  state() { return { ...this.read('state.json', {}) }; }
  saveState(patch) { const s = { ...this.state(), ...patch }; this.write('state.json', s); return s; }
  snapshot(day = dayKey(this.now())) { return this.read(`forum-${day}.json`, null); }
  latest() {
    const today = this.snapshot();
    if (today) return today;
    try {
      const days = fs.readdirSync(this.dir).map(f => /^forum-(\d{4}-\d\d-\d\d)\.json$/.exec(f)).filter(Boolean).map(m => m[1]).sort();
      return days.length ? this.snapshot(days[days.length - 1]) : null;
    } catch { return null; }
  }
  changed() { try { this.deps.onChanged?.(); } catch { /* 界面没开 */ } }

  // 站点域名：设置里填的优先；否则用本人公司邮箱的域名（助理页已从 WeLink 账号读到）。
  // 合作方 / 子公司邮箱（如合作伙伴账号）换成公司主域名，与考勤、门户一致（11-24 定；12-09 帖子栏补上：
  // 合作伙伴账号的心声 / 稼先按邮箱域拼成另一套站点，员工网里解析不到、登录中心的单点登录也带不过去）。
  // 手填值同样过 siteDomain（审查 P1 方案 A）：旧版设置页曾把自动推出的合作方域名静默存进设置，升级后自动自愈；
  // 填其它公司自定义域名不受影响。个人邮箱（qq / gmail 等）不当公司域名，回落到已知域名（审查 P2-1，同考勤）。
  domain() {
    const C = require('../company-domain');
    const s = this.settings();
    if (s.domain) return { domain: C.siteDomain(s.domain) || s.domain, from: 'settings' };
    const email = (() => { try { return this.deps.accountEmail?.() || ''; } catch { return ''; } })();
    const d = C.companyDomainOf(email);
    if (d) return { domain: d, from: 'email' };
    // 考勤等功能自动找到并记下的公司域名（core/company-domain.js）。
    return require('../company-domain').knownDomain(this.deps.dataDir);
  }
  bases() { return S.siteBases(this.domain().domain, this.deps.env || process.env); }
  // 只放行这几个站点的网址（点帖子用系统浏览器打开）。
  allowedUrl(url) {
    let u;
    try { u = new URL(String(url)); } catch { return false; }
    if (!/^https?:$/.test(u.protocol)) return false;
    return Object.values(this.bases()).some(b => { try { return new URL(b).host === u.host; } catch { return false; } });
  }

  // 可选功能开关（core/optional-features.js）：关着时 main.js 不调 start()；用到一半关掉走 close()，再开再 start()。
  start() {
    if (this.timers.length) return;
    if (!this.domain().domain) void require('../company-domain').resolveDomain(this.deps.dataDir, { lookupEmail: this.deps.lookupEmail || null, gitEmail: this.deps.gitEmail || null }).then(r => { if (r.domain) this.changed(); }).catch(() => {});
    fs.mkdirSync(this.workspace, { recursive: true });
    fs.writeFileSync(path.join(this.workspace, 'CLAUDE.md'), '# 公司论坛热帖整理\n\n' + INSTRUCTIONS + '\n', 'utf8');
    // 重启前没写完的摘要：标出来，下次同步或点「重新整理」再来。
    const snap = this.snapshot();
    if (snap && snap.summarizing) this.write(`forum-${snap.day}.json`, { ...snap, summarizing: false, summaryNote: 'Hub 重启前摘要没写完，点「重新整理」再来。' });
    // 收 AI 回答的循环一直要跑；noTimer（单测、或 CLAUDE_HUB_FORUM_TIMER=0）只关掉定时同步。noCollect 只给单测用。
    if (!this.deps.noCollect) this.timers.push(setInterval(() => { void this.collectJob().catch(e => console.warn('[company-forum] collect', e.message)); }, 4000));
    if (this.deps.noTimer) return;
    this.timers.push(setInterval(() => { void this.tick().catch(e => console.warn('[company-forum] tick', e.message)); }, 60000));
    const first = setTimeout(() => { void this.tick().catch(() => {}); }, 20000); this.timers.push(first);
  }
  close() { for (const t of this.timers) { clearInterval(t); clearTimeout(t); } this.timers = []; }

  nextSyncAt(s = this.settings(), now = this.now()) {
    const at = new Date(now), [h, m] = s.syncTime.split(':').map(Number);
    for (let i = 0; i < 8; i += 1) {
      const d = new Date(at.getFullYear(), at.getMonth(), at.getDate() + i, h, m);
      if (d.getTime() > now && (s.workdays || []).includes(d.getDay())) return d.getTime();
    }
    return null;
  }
  async tick() {
    const s = this.settings(), now = this.now(), d = new Date(now), minute = d.getHours() * 60 + d.getMinutes();
    if (!s.enabled || !(s.workdays || []).includes(d.getDay()) || minute < minutesOf(s.syncTime) || minute >= 21 * 60) return;
    const snap = this.snapshot();
    // 当天还没同步；或上次有站点没登录 / 没取到，30 分钟后再试（每天最多 6 次）；
    // 或站点域名变了（如升级后合作方邮箱改用公司主域名）：当天快照是按旧域名抓的，立刻按新域名重抓，不受次数限制（审查 P2-2）。
    const failed = snap && snap.sites.some(x => !x.ok) && (snap.attempts || 1) < 6 && now - (snap.at || 0) >= 30 * 60000;
    if (!snap || failed || this.domainMoved(snap)) { await this.sync({ reason: 'timer' }).catch(() => {}); return; }
    // 公司发文要及时：当天已同步过之后，每隔 docsEveryMin 分钟只重看发文这一站。
    const docs = snap.sites.find(x => S.siteById(x.id)?.docs);
    if (s.docsEveryMin > 0 && docs && now - (docs.at || 0) >= s.docsEveryMin * 60000) await this.sync({ sites: [docs.id], reason: 'docs' }).catch(() => {});
  }

  routes() {
    const list = [['edge', this.deps.edgeBrowser], ['hub', this.deps.browser]].filter(r => r[1]);
    const prefer = this.state().route;
    return prefer ? list.sort((a, b) => (b[0] === prefer) - (a[0] === prefer)) : list;
  }
  async open(kind, opts) {
    let login = null, edgeError = '';
    const errors = [];
    for (const [name, browser] of this.routes()) {
      if (this.deps.w3Paused?.()) return { needsLogin: true, paused: true, via: name };
      if (typeof browser[kind] !== 'function') continue;
      // Edge 已停在登录页：不再试 Hub 窗口（xGate 免密在 Hub 窗口里不生效，只会再白等半分钟以上，2026-12-02）。
      if (name === 'hub' && login?.via === 'edge') continue;
      try {
        const r = await browser[kind](opts);
        if (r && !r.needsLogin && !X.looksLikeLogin(r, opts.base)) { if (this.state().route !== name) this.saveState({ route: name }); return { ...r, via: name }; }
        login = { ...(r || {}), needsLogin: true, via: name };
      } catch (error) { errors.push(`${ROUTE_NAME[name]}：${short(error.message, 80)}`); if (name === 'edge') edgeError = error.message || '起不来'; }
    }
    // Edge 这次没起来（抛错）：带上原因，登录时据此退回 Hub 登录窗口，提示也不再指向 xGate（复审 P2）。
    if (login) return edgeError ? { ...login, edgeError } : login;
    throw Object.assign(new Error(errors.join('；') || '浏览器窗口不可用'), edgeError ? { edgeError } : {});
  }

  // 只在员工助手在线、已登录、没被熔断时试；每个榜都要认出至少一条有标题和链接的帖子才算数，否则按失败处理、计入熔断，
  async applyWeclaw(site, base, limit, entry, fresh) {
    const wf = this.deps.weclaw;
    if (!wf || !site.weclaw || !base) return false;
    try {
      if (!(await wf.usable('forum'))) return false;
      this.setProgress(`正在经员工助手打开${site.name}…`);
      const r = await wf.fetchPage(S.homeUrl(site, base), { format: 'html' });
      if (!r.ok) { wf.fail('forum', r.code); return false; }
      const cap = require('../weclaw-fetch').captureFromHtml(r.content, { finalUrl: r.finalUrl, headings: site.lists.map(l => l.heading) });
      if (X.looksLikeLogin(cap, base)) { wf.fail('forum', 'login'); return false; }
      const min = site.weclaw.prefer ? (site.weclaw.minPerList || 10) : 1;
      const all = X.postsForSite(site.weclaw.postLink ? { ...site, postLink: site.weclaw.postLink } : site, cap, { base, limit: Math.max(limit || 20, min) });
      const good = all.length === site.lists.length && all.every(l => l.posts.length >= min && l.posts.every(p => p.title && p.url));
      if (!good) { wf.fail('forum', 'parse'); return false; }
      const lists = all.map(l => ({ ...l, posts: l.posts.slice(0, limit || 20) }));
      wf.succeed('forum');
      Object.assign(entry, { ok: true, needsLogin: false, error: '', via: 'weclaw', lists });
      if (site.docs) fresh.push(...this.markNewDocs(entry));
      // 不写诊断文件：员工助手这条路取的是整页渲染结果，只在内存里解析。
      return true;
    } catch (error) { try { wf.fail('forum', error.message); } catch { /* 忽略 */ } return false; }
  }
  // 帖子正文：员工助手取页面文字，像样（不是登录页、不太短）才用。
  async weclawDetail(url, base) {
    const wf = this.deps.weclaw;
    if (!wf || !url) return '';
    try {
      if (!(await wf.usable('forum-detail'))) return '';
      const r = await wf.fetchPage(url, { format: 'text' });
      const text = r.ok ? String(r.content).replace(/\s+/g, ' ').trim() : '';
      if (!text || text.length < 80 || X.looksLikeLogin({ finalUrl: r.finalUrl, text, textLength: text.length }, base)) { wf.fail('forum-detail', r.code || 'short'); return ''; }
      wf.succeed('forum-detail');
      return text;
    } catch { return ''; }
  }
  weclawHint() {
    const wf = this.deps.weclaw;
    try { return wf && wf.isInstalled() ? 'open' : ''; } catch { return ''; }
  }

  // ---- 同步 ----
  sync({ sites = null, reason = 'manual' } = {}) {
    if (this.syncing) {
      // 多个登录回执只合并到下一次同步，不为每个回执另排一个任务。
      if (reason === 'login' || reason === 'w3-login-ok') for (const id of sites || []) this.pendingLoginSites.add(id); // w3 登上后的重读也排进下一轮（审查 m6 P1-2）
      return this.syncing;
    }
    this.syncError = '';
    this.syncing = this.collect({ only: sites, reason }).catch(error => {
      const why = error.code === 'EISDIR' ? '保存位置被同名文件夹占用（EISDIR）' : short(error.message, 120);
      this.syncError = `帖子同步失败：${why}。点「刷新」重试。`;
      throw error;
    }).finally(() => {
      this.syncing = null;
      this.progress = '';
      const pending = [...this.pendingLoginSites];
      this.pendingLoginSites.clear();
      if (pending.length) void this.sync({ sites: pending, reason: 'login' }).catch(error => console.warn('[company-forum] login sync', error.message));
      this.changed();
    });
    this.changed();
    return this.syncing;
  }
  setProgress(text) { this.progress = text; this.changed(); }
  async collect({ only = null, reason = 'manual' } = {}) {
    const now = this.now(), day = dayKey(now), s = this.settings(), bases = this.bases(), prev = this.snapshot(day);
    // 只重看发文（reason=docs）不算一次整体同步：同步时间、重试次数、AI 看点都沿用当天已有的。
    const light = reason === 'docs' && !!prev;
    const snap = { day, at: light ? prev.at : now, reason: light ? prev.reason : reason, extractionVersion: X.EXTRACTION_VERSION, attempts: light ? prev.attempts || 1 : (prev?.attempts || 0) + 1, domain: this.domain(), sites: [], overview: prev?.overview || [], ...(prev?.frontAi ? { frontAi: prev.frontAi, frontModel: prev.frontModel } : {}),
      summaryNote: light ? prev.summaryNote || '' : '', summarizing: light ? !!prev.summarizing : false, ...(light && prev.summaryAt ? { summaryAt: prev.summaryAt } : {}) };
    const haveRoute = this.routes().length > 0;
    const fresh = [];
    let loginHint = null, xgateAbsent = false;
    for (const site of S.SITES) {
      const old = prev?.sites?.find(x => x.id === site.id);
      if (only && !only.includes(site.id) && old) {
        // 局部重抓不能让另一站仍旧的抽取结果也变成新版。
        if (prev.extractionVersion !== X.EXTRACTION_VERSION) snap.extractionVersion = prev.extractionVersion || 0;
        snap.sites.push(old); continue;
      }
      const base = bases[site.id], home = S.homeUrl(site, base);
      const entry = { id: site.id, name: site.name, short: site.short, base: base || '', home, ok: false, needsLogin: false, error: '', lists: [], at: this.now() };
      if (!base) { entry.error = '还不知道公司站点的域名：在「设置」里填一次（一般就是公司邮箱 @ 后面那段）。'; snap.sites.push(entry); continue; }
      if (!haveRoute) { entry.error = '浏览器窗口不可用'; snap.sites.push(entry); continue; }
      const viaWeclaw = site.weclaw?.prefer && await this.applyWeclaw(site, base, s.perList, entry, fresh);
      // 前面的站已停在登录页、且明确检测到 xGate 没在运行：这个站免密也登不上，不再打开空等（每站约 65 秒），直接标「需要登录」；
      // 页面上照样有这个站的「重试免密登录」。体检结果不是「没运行」（未知、已运行）时照常打开。
      if (!viaWeclaw && xgateAbsent) {
        Object.assign(entry, { needsLogin: true, loginHint, skippedWait: true, error: `${site.name}没能免密登录：` + loginHint.text });
        if (site.weclaw && !site.weclaw.prefer) await this.applyWeclaw(site, base, s.perList, entry, fresh);
        if (entry.ok) { delete entry.skippedWait; delete entry.loginHint; } else entry.weclawHint = this.weclawHint();
      } else if (!viaWeclaw) {
        this.setProgress(`正在打开${site.name}…`);
        try {
          const cap = await this.open('capture', { url: S.entryUrl(site, base, snap.domain.domain, this.deps.env || process.env), base, clickText: site.clickText, clickUnless: site.clickUnless || null, sections: site.lists.map(l => l.heading), api: site.api, loginGraceMs: 25000, until: site.docsApi || null });
          entry.via = cap.via || '';
          if (cap.needsLogin && cap.edgeError) {
            entry.needsLogin = true;
            entry.edgeUnavailable = true;
            entry.edgeError = short(cap.edgeError, 120);
            entry.error = `${site.name}需要登录：后台 Edge 这次没起来（${short(cap.edgeError, 80)}），没法免密登录。点「重试免密登录」会先再试一次 Edge，还不行就弹出登录窗口让你登录一次。`;
          }
          else if (cap.needsLogin) {
            entry.needsLogin = true;
            // 体检本机 xGate（每次同步只查一次），提醒是没运行还是没打开 w3 免密登录。
            loginHint = loginHint || await (this.deps.diagnoseLogin || require('../company-xgate').diagnoseLogin)().catch(() => null);
            // 只有「走的是 Edge、页面打开了（没有网络错误）、停在公司统一登录页、体检明确 xGate 没运行」四条都成立，才让后面的站跳过等待（复核 P1-4）。
            const loginPage = (() => { try { return /^login\./i.test(new URL(String(cap.finalUrl || '')).host); } catch { return false; } })();
            if (loginHint?.xgate === 'absent' && cap.via === 'edge' && !cap.navError && !cap.edgeError && Number(cap.textLength) > 0 && loginPage) xgateAbsent = true;
            if (loginHint) entry.loginHint = loginHint;
            entry.error = `${site.name}没能免密登录：` + (loginHint?.text || '确认 xGate 里打开了「w3 免密登录」，再点「重试免密登录」。');
          }
          else {
            entry.lists = X.postsForSite(site, cap, { base, limit: s.perList });
            entry.ok = entry.lists.some(l => l.posts.length);
            if (entry.ok && site.docs) fresh.push(...this.markNewDocs(entry));
            if (!entry.ok) entry.error = `${site.name}打开了，但没认出热帖（页面可能改版了）。诊断信息存在本机，可以让 CodeAgent 帮忙看。`;
          }
          this.writeDiagnostic(site, cap, entry);
        } catch (error) { entry.openFailed = true; entry.error = `${site.name}没打开：${short(error.message, 120)}`; if (error.edgeError) { entry.edgeUnavailable = true; entry.edgeError = short(error.edgeError, 120); } }
        if (!entry.ok && site.weclaw && !site.weclaw.prefer) await this.applyWeclaw(site, base, s.perList, entry, fresh);
        if (!entry.ok && entry.needsLogin) entry.weclawHint = this.weclawHint();
      }
      // 这个站有了新结果：之前某次「登录」留下的失败原因作废，页面显示这次的提示（审查 P1-6：旧的 loginError 盖住了新的 xGate 提醒）。
      // 正在登录的站不动，登录那边结束时会写上自己的结论。
      if (this.logins[site.id] !== 'waiting') this.loginErrors[site.id] = '';
      snap.sites.push(entry);
    }
    // 排在前面的帖子读正文摘录（给摘要用）；上一次同步读过的不重读。
    const picked = M.pickForSummary(snap, s.summarize);
    const oldPosts = new Map((prev?.sites || []).flatMap(x => x.lists.flatMap(l => l.posts)).map(p => [p.url || p.title, p]));
    const oldExcerpt = new Map([...oldPosts].filter(([, p]) => p.excerpt).map(([k, p]) => [k, p.excerpt]));
    // 重抓的站点：同一帖已写好的一句话摘要接着用（重新整理时再覆盖）。
    for (const p of snap.sites.flatMap(x => x.lists.flatMap(l => l.posts))) { const old = oldPosts.get(p.url || p.title); if (old?.summary && !p.summary) p.summary = old.summary; }
    if (light) {
      for (const p of snap.sites.flatMap(x => x.lists.flatMap(l => l.posts))) { const old = oldPosts.get(p.url || p.title); if (old?.excerpt && !p.excerpt) p.excerpt = old.excerpt; }
      // 取数这几十秒里快照可能被别处改过（AI 摘要写完）：以磁盘上最新的为底，只换掉这次重看的站点。
      const cur = this.snapshot(day) || prev;
      const curPosts = new Map(cur.sites.flatMap(x => x.lists.flatMap(l => l.posts)).map(p => [p.url || p.title, p]));
      const refreshed = snap.sites.filter(e => !only || only.includes(e.id) || !cur.sites.some(x => x.id === e.id));
      for (const p of refreshed.flatMap(x => x.lists.flatMap(l => l.posts))) { const old = curPosts.get(p.url || p.title); if (old?.summary) p.summary = old.summary; }
      Object.assign(snap, { ...cur, extractionVersion: snap.extractionVersion, sites: snap.sites.map(e => refreshed.includes(e) ? e : cur.sites.find(x => x.id === e.id) || e) });
      this.write(`forum-${day}.json`, snap);
      this.notifyDocs(fresh);
      this.changed();
      return snap;
    }
    let n = 0;
    for (const x of picked) {
      const p = x.post, key = p.url || p.title;
      n += 1;
      if (oldExcerpt.has(key)) { p.excerpt = oldExcerpt.get(key); continue; }
      if (!p.url) { if (p.abstract) p.excerpt = p.abstract; continue; }
      this.setProgress(`正在读帖子正文 ${n}/${picked.length}…`);
      const detailBase = snap.sites.find(e => e.id === x.site)?.base;
      try {
        const d = await this.open('detail', { url: p.url, base: detailBase, api: S.siteById(x.site).api });
        if (d && !d.needsLogin) {
          p.excerpt = short(d.text, EXCERPT_CHARS);
          // 排行里没有的数字（心声只有标题和链接）从详情页的接口数据补上。
          const extra = X.countsFromJson((d.json || []).map(r => r.json));
          for (const k of ['views', 'replies', 'likes', 'favs', 'time']) if (p[k] == null && extra[k] != null) p[k] = extra[k];
        }
      } catch { /* 读不到正文就只按标题写 */ }
      if (!p.excerpt && S.siteById(x.site)?.weclaw) {
        const text = await this.weclawDetail(p.url, detailBase);
        if (text) p.excerpt = short(text, EXCERPT_CHARS);
      }
      if (!p.excerpt && p.abstract) p.excerpt = p.abstract; // 发文接口自带的摘要
    }
    snap.picked = picked.map(x => ({ source: x.source, site: x.site, title: x.post.title }));
    this.write(`forum-${day}.json`, snap);
    this.pruning = this.prune();
    this.notifyDocs(fresh);
    // 头版第 2 期：取跟帖（全天一次；失败只记日志，不影响上面已存好的快照和第 1 期栏目）。
    if (!this.deps.noReplies) await this.fetchReplies(snap).catch(error => console.warn('[company-forum] replies', error.message));
    if (picked.length) this.summarize(day, picked); else this.changed();
    return snap;
  }
  // 发文是否新出现：记下每条第一次看到的时间（state.seenDocs）。第一次同步只打底，不算新；返回这次新出现的几条。
  markNewDocs(entry) {
    const st = this.state(), first = !st.seenDocs, seen = { ...(st.seenDocs || {}) }, now = this.now(), fresh = [];
    for (const list of entry.lists) for (const p of list.posts) {
      const key = p.id || p.url;
      if (!(key in seen)) { seen[key] = first ? 0 : now; if (!first) fresh.push({ list: list.label, title: p.title }); }
      if (seen[key]) p.firstSeen = seen[key];
    }
    const keep = Object.entries(seen).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1)).slice(0, SEEN_KEEP);
    this.saveState({ seenDocs: Object.fromEntries(keep) });
    return fresh;
  }
  // 有新发文：交给提醒总线（开着桌宠时桌宠说，没开时右下角通知卡），点开到帖子页。
  notifyDocs(fresh) {
    if (!fresh.length || !this.settings().docsNotify || typeof this.deps.publish !== 'function') return;
    try {
      this.deps.publish({ id: `docs:${this.now()}`, kind: 'docs', notify: true, page: 'forum', cta: '打开帖子',
        title: `公司发文上新 ${fresh.length} 条`, text: fresh.slice(0, 3).map(x => `【${x.list}】${short(x.title, 40)}`).join('\n') + (fresh.length > 3 ? `\n……共 ${fresh.length} 条` : '') });
    } catch { /* 提醒发不出去不影响同步 */ }
  }
  // 本机诊断：页面认帖失败时，看截到了哪些接口、什么字段（只存结构和前几条标题，不出这台电脑）。
  writeDiagnostic(site, cap, entry) {
    try {
      const keys = v => v && typeof v === 'object' ? Object.keys(Array.isArray(v) ? (v[0] || {}) : v).slice(0, 30) : [];
      this.write(`diagnostic-${site.id}.json`, { at: this.now(), finalUrl: cap.finalUrl, ...(cap.navError ? { navError: cap.navError } : {}), title: cap.title, textLength: cap.textLength, needsLogin: entry.needsLogin, ok: entry.ok,
        lists: entry.lists.map(l => ({ key: l.key, from: l.from, count: l.posts.length })),
        sections: (cap.sections || []).map(x => ({ heading: x.heading, found: !!x.found, links: (x.links || []).length, lines: (x.lines || []).slice(0, 12) })),
        links: (cap.links || []).length, sampleLinks: (cap.links || []).slice(0, 15),
        json: (cap.json || []).map(r => ({ url: String(r.url).replace(/\?.*$/, ''), status: r.status, keys: keys(r.json), arrays: X.postArrays(r.json).map(a => a.length) })) });
    } catch { /* 诊断写不了不要紧 */ }
  }
  // ---- 头版第 2 期：跟帖 ----
  // 在已登录的站点页面里跑脚本：和取首页一样先过公司统一登录入口（心声直开只有游客视图、拿不到令牌，复审 P1-4）；
  async queryPage(siteId, base, script) {
    const site = S.siteById(siteId);
    const url = S.entryUrl(site, base, this.domain().domain, this.deps.env || process.env);
    let last = '', edgeLogin = false;
    for (const [name, browser] of this.routes()) {
      if (this.deps.w3Paused?.()) throw new Error('已退出 w3 登录，不取跟帖');
      try {
        if (name === 'edge' && typeof browser.query === 'function') {
          const r = await browser.query({ url, base, script, maxMs: 180000 });
          if (r && r.ok) return { value: r.value, partial: !!r.partial };
          edgeLogin = !!r?.needsLogin; last = r?.error || '没取到';
        } else if (name === 'hub' && typeof browser.evaluate === 'function' && !edgeLogin) {
          const host = new URL(base).host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const r = await browser.evaluate({ url, readyUrl: new RegExp('^https?://' + host + '(/|$)', 'i'), script, maxMs: 180000, loginGraceMs: 30000 });
          if (r && r.ok) return { value: r.value, partial: false };
          last = r?.error || '没取到';
        }
      } catch (error) { last = short(error.message, 80); }
    }
    throw new Error(last || '没有可用的浏览器通道');
  }
  // 当天热榜前 N 帖（心声、稼先）的跟帖和讲话、制度类发文的正文，存 replies-YYYY-MM-DD.json；请求数、耗时、存档大小写日志。
  // 全天一次（复审 P1-5）：某站当天已经取成功就不再取；只补取失败或还没取的站，已有的好数据不会被空结果或失败覆盖。
  // 任免类帖子和发文一律不取（标题里常带人名，复审 P1-1）。
  async fetchReplies(snap) {
    const n = Math.max(0, Math.min(40, Number(this.settings().replyPosts) || 0));
    if (!n || !this.routes().length) return null;
    const FP = require('./frontpage');
    const old = this.read(`replies-${snap.day}.json`, null);
    const file = old && old.day === snap.day ? { ...old, posts: { ...(old.posts || {}) }, docs: { ...(old.docs || {}) }, log: [...(old.log || [])] } : { day: snap.day, at: this.now(), posts: {}, docs: {}, log: [] };
    const done = new Set(file.log.filter(x => !x.error && x.requests > 0 && (x.got || 0) > 0).map(x => x.site));
    const pick = (siteId, lists, max) => {
      const e = snap.sites.find(x => x.id === siteId && x.ok);
      if (!e) return [];
      const seen = new Set(), out = [];
      for (const l of e.lists) if (!lists || lists.includes(l.key)) for (const p of l.posts) {
        if (out.length >= max) return out;
        const key = R.postKey(p), id = R.postIdOf(siteId, p);
        if (!key || !id || seen.has(key) || FP.isAppoint({ title: p.title, listLabel: l.label }) || !R.titleSafe(p.title)) continue;
        seen.add(key); out.push({ key, id, p, base: e.base, listKey: l.key });
      }
      return out;
    };
    // 稼先：只有回复最多的那一帖（头条候选）翻满 6 页，其余每帖 1 页（200 条）。
    const jx = pick('jx', null, n);
    const top = jx.slice().sort((a, b) => (Number(b.p.replies) || 0) - (Number(a.p.replies) || 0))[0];
    for (const x of jx) x.pages = x === top ? 6 : 1;
    // 发文：讲话、制度各取前 3（复审 P2-1：以前前 6 篇被讲话占满）。
    const jobs = { xinsheng: pick('xinsheng', null, n), jx, w3: [...pick('w3', ['policy'], 3), ...pick('w3', ['corporate'], 3)] };
    const todo = Object.entries(jobs).filter(([siteId, list]) => list.length && !done.has(siteId));
    if (!todo.length) return old && old.day === snap.day ? old : null; // 全都取过或没有要取的：不重写存档
    for (const [siteId, list] of todo) {
      const t0 = this.now();
      this.setProgress(`正在读${S.siteById(siteId)?.name || siteId}的跟帖（${list.length} 帖）…`);
      const entry = { site: siteId, posts: list.length, at: t0 };
      try {
        const jobsOf = list.map(x => ({ key: x.key, id: x.id, ...(x.pages ? { pages: x.pages } : {}) }));
        const script = siteId === 'xinsheng' ? R.xsScript(jobsOf) : siteId === 'jx' ? R.jxScript(jobsOf) : R.w3Script(jobsOf);
        const q = await this.queryPage(siteId, list[0].base, script), v = q.value;
        let got = 0;
        if (siteId === 'w3') { for (const x of list) if (v?.docs?.[x.key]) { file.docs[x.key] = { title: x.p.title, url: x.p.url || '', list: x.listKey || '', text: R.quotableSentences(v.docs[x.key]).slice(0, 4000) }; got += 1; } }
        // 页面脚本已脱敏；这里再按白名单过一遍再落盘（只留正文、赞、楼层、时间），每帖最多 100 条、每条楼中楼最多 5 条。
        else for (const x of list) {
          const g = v?.posts?.[x.key];
          if (!g || !Array.isArray(g.list)) continue;
          const byLike = (a, b) => b.l - a.l || a.t - b.t;
          let dropped = 0;
          const keep = t => { const y = R.safeText(t); if (!y) dropped += 1; return y; };
          const list = g.list.map(c => ({ f: Number(c.f) || 0, l: Number(c.l) || 0, t: Number(c.t) || 0, x: keep(c.x), s: (Array.isArray(c.s) ? c.s : []).map(r => ({ l: Number(r.l) || 0, t: Number(r.t) || 0, x: keep(r.x) })).filter(r => r.x).sort(byLike).slice(0, 5) })).filter(c => c.x).sort(byLike).slice(0, 100);
          file.posts[x.key] = { site: siteId, title: x.p.title, url: x.p.url || '', total: Number(g.total) || 0, skipped: (Number(g.skipped) || 0) + dropped, list };
          got += 1;
        }
        Object.assign(entry, { got, requests: Number(v?.requests) || 0, ms: Number(v?.ms) || (this.now() - t0), bytes: Number(v?.bytes) || 0, errors: (Array.isArray(v?.errors) ? v.errors : []).slice(0, 5).map(errorKind) });
        if (!got) entry.error = '一帖都没取到';
        else if (q.partial || v?.stopped) entry.error = q.partial ? '超时，只取到一部分' : '登录失效，只取到一部分';
      } catch (error) { Object.assign(entry, { got: 0, requests: 0, ms: this.now() - t0, error: FETCH_FAIL_KEEP.has(error.message) ? error.message : '浏览器查询失败' }); }
      file.log = file.log.filter(x => x.site !== siteId).concat(entry);
    }
    // 存档上限 2 MB（按 UTF-8 字节，复核 P1-2）：超了先去掉楼中楼，再把每帖的跟帖从低赞往下砍（100 → 50 → 20 → 10 条）；
    // 头条候选（回复最多的那一帖）留到最后才砍，吵架现场要用它。
    const bytes = () => Buffer.byteLength(JSON.stringify(file), 'utf8');
    const leadKey = jx.concat(jobs.xinsheng).slice().sort((a, b) => (Number(b.p.replies) || 0) - (Number(a.p.replies) || 0))[0]?.key;
    const steps = [() => { for (const p of Object.values(file.posts)) for (const c of p.list) c.s = []; }]
      .concat([50, 20, 10].map(k => () => { for (const [key, p] of Object.entries(file.posts)) if (key !== leadKey) p.list = p.list.slice(0, k); }))
      .concat([() => { for (const p of Object.values(file.posts)) p.list = p.list.slice(0, 20); }])
      .concat([() => { for (const p of Object.values(file.posts)) p.list = p.list.slice(0, 5); }])
      .concat([() => { for (const p of Object.values(file.posts)) for (const c of p.list) c.x = String(c.x).slice(0, 120); }])
      .concat([() => { const keys = Object.keys(file.posts).filter(k => k !== leadKey); while (bytes() > 2e6 && keys.length) delete file.posts[keys.pop()]; }]);
    for (const step of steps) { if (bytes() <= 2e6) break; step(); }
    file.at = this.now();
    this.write(`replies-${snap.day}.json`, file);
    let size = 0;
    try { size = fs.statSync(this.file(`replies-${snap.day}.json`)).size; } catch { /* 拿不到大小不要紧 */ }
    console.log(`[company-forum] 跟帖：${file.log.map(x => `${x.site} ${x.posts} 帖 ${x.requests} 次请求 ${Math.round((x.ms || 0) / 1000)} 秒${x.error ? '（' + x.error + '）' : ''}`).join('；')}；存档 ${Math.round(size / 1024)} KB`);
    return file;
  }
  // 交给模型的头版材料（只在每天那一次摘要调用里带上）。头条按和头版同样的规则选（带上之前 10 天的存档，复审 P2-2）；
  // 任免类发文、帖子不进模型（复审 P1-1）。
  frontInputFor(snap) {
    const rf = this.read(`replies-${snap.day}.json`, null);
    if (!rf || rf.day !== snap.day) return null;
    const FP = require('./frontpage');
    let prior = [];
    try { prior = fs.readdirSync(this.dir).map(f => /^forum-(\d{4}-\d\d-\d\d)\.json$/.exec(f)).filter(Boolean).map(m => m[1]).filter(d => d < snap.day && d >= dayKey(new Date(`${snap.day}T12:00:00`).getTime() - 62 * 86400000)).sort(); } catch { /* 没有往期就只看当天 */ }
    const snaps = {};
    for (const d of prior) { const x = this.snapshot(d); if (x && FP.hasContent(x)) snaps[d] = x; }
    const lead = FP.pickLead(snap, { days: Object.keys(snaps).sort(), snaps });
    const leadKey = lead ? lead.key : '';
    const leadList = leadKey ? R.leadListOf(rf, leadKey) : [];
    const moodList = Object.entries(rf.posts || {}).filter(([, x]) => x.site === 'xinsheng' && !FP.isAppoint({ title: x.title })).flatMap(([key]) => R.leadListOf(rf, key)).sort((a, b) => b.l - a.l || a.t - b.t);
    // 讲话、制度交替排（复核 P2-1：以前讲话排满前 3，制度一篇也进不了模型）。
    const all = Object.entries(rf.docs || {}).filter(([, d]) => !FP.isAppoint({ title: d.title }) && R.titleSafe(d.title)).map(([key, d]) => ({ key, title: d.title, text: R.quotableSentences(d.text), policy: d.list === 'policy' })).filter(d => d.text);
    const pol = all.filter(d => d.policy), cor = all.filter(d => !d.policy), docs = [];
    while (pol.length || cor.length) { if (pol.length) docs.push(pol.shift()); if (cor.length) docs.push(cor.shift()); }
    const f = R.frontInput({ lead: lead ? { title: lead.title, facts: lead.facts.filter(x => !/^在榜第/.test(x)) } : null, leadList, moodList, docs });
    return f ? { ...f, leadKey } : null;
  }

  // 超过保留天数的存档自动删最旧的；保留天数为 0（永久）时不删。异步 I/O，不卡主进程；某个文件删不掉（被占用）跳过它接着删别的。
  async prune() {
    const days = Number(this.settings().keepDays);
    if (!(days > 0)) return 0;
    const keep = dayKey(this.now() - days * 86400000);
    let names = [];
    try { names = await fs.promises.readdir(this.dir); } catch { return 0; }
    let n = 0;
    for (const f of names) {
      const m = /^(forum|replies)-(\d{4}-\d\d-\d\d)\.json$/.exec(f);
      if (!m || m[2] >= keep) continue;
      try { await fs.promises.unlink(this.file(f)); if (m[1] === 'forum') n += 1; this.archiveChanged(m[2]); } catch { /* 这个删不掉，下次再删 */ }
    }
    return n;
  }

  // ---- 今日看点头版（core/company-forum/frontpage.js 纯计算；这里只管读存档和本机记录） ----
  // 内存缓存（复审 P1-3）：存档日子列表、每天有没有内容、读过的快照、算好的头版。存档写入或删除时（archiveChanged）作废。
  // 每天有没有内容另存一份 frontpage-index.json（按文件修改时间失效），Hub 重启后不必重读一年的存档。
  cache() { return (this.fpCache ||= { list: null, index: null, snaps: new Map(), pages: new Map() }); }
  async archiveDays() {
    const c = this.cache();
    let names = [];
    try { names = await fs.promises.readdir(this.dir); } catch { return []; }
    const days = names.map(f => /^forum-(\d{4}-\d\d-\d\d)\.json$/.exec(f)).filter(Boolean).map(m => m[1]).sort();
    // 别处（如手工拷进来的存档）改了文件集合：缓存一并作废。
    if (c.list && c.list.join() !== days.join()) { c.list = null; c.pages.clear(); }
    return days;
  }
  async readSnap(day) {
    const c = this.cache();
    if (c.snaps.has(day)) { const v = c.snaps.get(day); c.snaps.delete(day); c.snaps.set(day, v); return v; }
    let v = null;
    try { v = JSON.parse(await fs.promises.readFile(this.file(`forum-${day}.json`), 'utf8')); } catch { v = null; }
    c.snaps.set(day, v);
    while (c.snaps.size > 120) c.snaps.delete(c.snaps.keys().next().value);
    return v;
  }
  // 有看点的日子（编期号、往期翻页用）。
  async issueDays() {
    const c = this.cache();
    const days = await this.archiveDays();
    if (c.list && c.list.join() === days.join()) return c.list.filter(d => c.index[d]?.c);
    const FP = require('./frontpage');
    let idx = c.index || this.read('frontpage-index.json', {});
    if (!idx || typeof idx !== 'object' || Array.isArray(idx)) idx = {}; // 索引文件坏了（null、数组）：重建
    const next = {};
    let dirty = false;
    const stats = await Promise.all(days.map(d => fs.promises.stat(this.file(`forum-${d}.json`)).then(s => s.mtimeMs, () => null)));
    for (let i = 0; i < days.length; i++) {
      const day = days[i], mtime = stats[i];
      if (mtime === null) continue;
      const was = idx[day];
      if (was && typeof was === 'object' && was.m === mtime) { next[day] = was; continue; }
      next[day] = { m: mtime, c: FP.hasContent(await this.readSnap(day)) };
      dirty = true;
    }
    if (dirty || Object.keys(idx).length !== Object.keys(next).length) { try { this.write('frontpage-index.json', next); } catch { /* 索引写不了下次重算 */ } }
    c.index = next; c.list = days.filter(d => next[d]);
    return c.list.filter(d => next[d].c);
  }
  // 关注词：第一次取时自动带上本机部门（社区「全站动态」已从公司域账号读到并缓存）；所在地暂无可靠来源，找不到就空着。
  watchWords() {
    const st = this.state();
    if (Array.isArray(st.watchWords)) return st.watchWords;
    const auto = [];
    try {
      const dpt = String(JSON.parse(fs.readFileSync(path.join(this.deps.dataDir, 'community', 'department.json'), 'utf8')).dpt || '');
      const first = dpt.split(/[,，]/)[0].trim();
      if (first) auto.push(first.slice(0, 30));
    } catch { /* 没查到部门就空着 */ }
    this.saveState({ watchWords: auto });
    return auto;
  }
  // 只收字符串数组（逐项去空白、限 30 字、去重、最多 12 个）；别的入参一律拒绝，已有关注词不动（复审 P1-1）。
  setWatchWords(words) {
    if (!Array.isArray(words) || words.some(w => typeof w !== 'string')) throw new Error('关注词格式不对：要一组文字');
    const list = [...new Set(words.map(w => w.replace(/\s+/g, ' ').trim().slice(0, 30)).filter(Boolean))].slice(0, 12);
    this.saveState({ watchWords: list });
    this.cache().pages.clear();
    return list;
  }
  // 打开今天的看点记一笔（连续看了 N 天用），只留最近 400 天。
  markRead(day = dayKey(this.now())) {
    const st = this.state();
    const days = new Set(st.readDays || []);
    if (!days.has(day)) { days.add(day); this.saveState({ readDays: [...days].sort().slice(-400) }); }
    return [...days].sort().slice(-400);
  }
  // 某一天的头版：读那天和之前 62 天内的存档（够算「上月同期」和连续在榜），交给纯函数算。
  // day 空 = 最新一期；markRead = 打开的是今天这期就顺手记一笔「看过」（和取数合成一次调用，复审 P1-3）。
  async frontpage(day = '', { markRead = false } = {}) {
    if (day == null) day = '';
    if (typeof day !== 'string' || (day && !/^\d{4}-\d\d-\d\d$/.test(day))) throw new Error('日期格式不对，要 YYYY-MM-DD');
    const FP = require('./frontpage');
    const issues = await this.issueDays();
    const today = dayKey(this.now());
    const target = day && issues.includes(day) ? day : issues[issues.length - 1] || null;
    if (markRead && target === today) this.markRead(today);
    const watchWords = this.watchWords();
    const readDays = this.state().readDays || [];
    const streak = FP.readStreak(readDays, today, this.settings().workdays);
    if (!target) return { ok: true, page: null, issueDays: issues, today, watchWords, streak, archiveVer: this.archiveVer || 0 };
    const c = this.cache(), key = [target, issues.length, watchWords.join('|'), streak].join('#');
    const ver = this.archiveVer || 0; // 读盘期间存档若变了（写入、清理），算出来的这版不进缓存，也报旧版号，界面会再取一次
    let built = c.pages.get(key);
    if (!built) {
      const from = dayKey(new Date(`${target}T12:00:00`).getTime() - 62 * 86400000);
      const want = issues.filter(d => d >= from && d <= target); // 用本次取到的列表：并发清理会把缓存列表置空
      const snaps = await Promise.all(want.map(d => this.readSnap(d)));
      const snapshots = {};
      want.forEach((d, i) => { if (snaps[i]) snapshots[d] = snaps[i]; });
      const replies = await fs.promises.readFile(this.file(`replies-${target}.json`), 'utf8').then(JSON.parse, () => null);
      const page = FP.buildFrontPage({ day: target, snapshots, issueDays: issues, watchWords, streak, replies });
      built = { page, copy: page ? FP.copyText(page) : '' };
      if ((this.archiveVer || 0) === ver) {
        c.pages.set(key, built);
        while (c.pages.size > 60) c.pages.delete(c.pages.keys().next().value);
      }
    }
    return { ok: true, page: built.page, issueDays: issues, today, watchWords, streak, copy: built.copy, archiveVer: ver };
  }

  // ---- 摘要（CodeAgent） ----
  summarize(day, picked = null) {
    const snap = this.snapshot(day);
    if (!snap) throw new Error('今天还没同步');
    const list = picked || M.pickForSummary(snap, this.settings().summarize);
    if (!list.length) throw new Error('没有可整理的帖子');
    // 摘录在 picked 的帖子对象上；重新整理时从快照里找回来。
    const posts = new Map(snap.sites.flatMap(x => x.lists.flatMap(l => l.posts.map(p => [x.id + '|' + p.title, p]))));
    const items = list.map(x => ({ ...x, post: posts.get(x.site + '|' + x.post.title) || x.post }));
    this.write(`forum-${day}.json`, { ...snap, summarizing: true, summaryNote: 'AI 正在写摘要，先看热帖列表。' });
    // 头版要模型做的几件小事并进这一次调用（不另开调用）：头条标题、头条跟帖归派、心声跟帖打情绪、发文挑原句。
    let front = null;
    try { front = this.frontInputFor(snap); } catch (error) { console.warn('[company-forum] front input', error.message); }
    const prompt = M.summaryPrompt(items, { day }) + R.frontPrompt(front);
    this.job = { id: randomUUID(), day, picked: items.map(x => ({ source: x.source, site: x.site, title: x.post.title })), prompt, front };
    this.changed();
    void this.pump();
    return { ok: true };
  }
  sessionBusy(id) {
    const s = id && this.deps.getSession(id);
    if (!s) return false;
    return !!this.deps.isAgentTurnActive?.(id) || s.status === 'running';
  }
  lastFinal(id) {
    const meta = this.deps.getSession(id) || this.deps.getSessionMetadata?.(id);
    const records = meta && this.deps.readFinals ? this.deps.readFinals(meta) : [];
    return records && records.length ? records[records.length - 1] : null;
  }
  async ensureSession() {
    let id = this.state().sessionId;
    const meta = id && (this.deps.getSession(id) || this.deps.getSessionMetadata?.(id));
    if (meta && require('../feature-agent-choice').stale(this.deps.dataDir, 'forum', meta)) {
      if (this.sessionBusy(id)) throw new Error('上一轮汇总还在回答，答完后使用新模型');
      await this.deps.closeSession?.(id);
      id = null;
      this.saveState({ sessionId: null, primed: null });
    }
    if (id && this.deps.getSession(id)) return id;
    if (id && this.deps.getSessionMetadata?.(id)) {
      try { await this.deps.resumeSession(id); } catch { /* 恢复不了就新开 */ }
      if (this.deps.getSession(id)) return id;
    }
    id = randomUUID();
    const picked = require('../feature-agent-choice').session(this.deps.dataDir, 'forum', 'codeagent', { id, cwd: this.workspace, title: '论坛热帖整理', purpose: PURPOSE, autonomous: true, noInheritCursor: true });
    const created = await this.deps.createSession(picked.kind, picked.opts);
    if (!created || created.id !== id) throw new Error('整理会话没能打开');
    this.saveState({ sessionId: id, primed: null });
    return id;
  }
  // 接口优先（2026-12-05，core/interface-first.js）：帖子摘录本就由 Hub 拼进提问，先经本机公司模型接口单轮作答，
  // 不开常驻整理会话；运行时不在、「方式」不是接口或接口不可用时，回到下面的整理会话（每个任务只试一次接口）。
  async tryInterface(job) {
    let fellBack = null;
    job.viaInterface = true; job.sentAt = this.now();
    this.changed();
    try {
      const text = await require('../interface-first').interfaceFirst({
        feature: 'forum', system: INSTRUCTIONS, prompt: job.prompt, timeoutMs: 180000, runtime: this.deps.runtime ?? null,
        legacyLabel: '整理会话', legacy: note => { fellBack = note || { text: '' }; return null; },
        onFallback: note => console.warn('[company-forum] ' + note.text),
        wrap: (answer, info) => { job.viaLabel = require('../feature-route-label').ifaceLabel(info.source); return answer; },
      });
      if (text === null) { job.viaInterface = false; job.sentAt = null; job.fallbackNote = fellBack?.text || ''; return false; }
      this.finishSummary(job, text, null);
    } catch (error) {
      this.finishSummary(job, '', error.message);
    }
    return true;
  }
  async pump() {
    const job = this.job;
    if (!job || job.sentAt || this.pumping) return;
    if (!job.interfaceTried) {
      job.interfaceTried = true;
      this.pumping = true;
      let handled = false;
      try { handled = await this.tryInterface(job); } finally { this.pumping = false; }
      if (handled) return;
    }
    this.pumping = true;
    try {
      const id = await this.ensureSession();
      // 常驻会话会复用：记下本轮之前最后一条接口报错，旧错（例如修好 key 之前的 401）不拦本轮。
      const apiErrorBaseline = apiErrorId(this, id);
      const auth = failuresFor(this).read(id, apiErrorBaseline);
      if (auth) throw new Error(auth);
      if (this.sessionBusy(id)) return; // 会话还在忙上一件事：下一轮再发
      const st = this.state();
      const prompt = st.primed === id ? job.prompt : INSTRUCTIONS + '\n\n---\n\n' + job.prompt;
      job.baseline = this.lastFinal(id)?.id || null;
      job.apiErrorBaseline = apiErrorBaseline;
      job.sessionId = id;
      job.sentAt = this.now();
      const receipt = await this.deps.sendPrompt(id, prompt, randomUUID());
      if (!receipt || receipt.notSent || (receipt.ok === false && !receipt.unconfirmed && receipt.sendStatus !== 'stuck')) throw new Error(receipt?.error || '没有发进整理会话');
      this.saveState({ primed: id });
    } catch (error) {
      this.finishSummary(job, '', error.message);
    } finally { this.pumping = false; this.changed(); }
  }
  async collectJob() {
    const job = this.job;
    if (!job || job.viaInterface) return; // 接口作答自己收尾
    if (!job.sentAt) { void this.pump(); return; }
    const final = this.lastFinal(job.sessionId);
    const fresh = final && final.id !== job.baseline && String(final.text || '').trim();
    const auth = fresh ? '' : failuresFor(this).read(job.sessionId, job.apiErrorBaseline ?? null);
    if (auth) { this.finishSummary(job, '', auth); return; }
    if (this.sessionBusy(job.sessionId)) { if (this.now() - job.sentAt > JOB_TIMEOUT_MS * 2) this.finishSummary(job, '', '整理会话忙了太久'); return; }
    if (fresh) { this.finishSummary(job, final.text, null); return; }
    if (this.now() - job.sentAt > JOB_TIMEOUT_MS) this.finishSummary(job, '', `整理会话 ${Math.round(JOB_TIMEOUT_MS / 60000)} 分钟没给出回答`);
  }
  finishSummary(job, text, error) {
    if (this.job === job) this.job = null;
    const snap = this.snapshot(job.day);
    if (!snap) { this.changed(); return; }
    const parsed = error ? null : M.parseSummary(text, job.picked);
    const next = { ...snap, summarizing: false };
    // 头版：模型给的归派、情绪、标题、原句（逐字核对过）；交给模型的字数和调用次数记下来。
    if (job.front) {
      const fa = error ? null : R.parseFront(M.jsonIn(text), job.front);
      next.frontModel = { chars: job.prompt.length, calls: 1, ok: !!fa, at: this.now() };
      if (fa) next.frontAi = { leadKey: job.front.leadKey, ...(fa.title ? { title: fa.title } : {}), ...(fa.factions ? { factions: fa.factions } : {}), ...(fa.mood ? { mood: R.moodOf(fa.mood) } : {}), ...(fa.quotes ? { quotes: fa.quotes } : {}) };
      console.log(`[company-forum] 头版模型：交给模型 ${job.prompt.length} 字，1 次调用，${fa ? '结果可用' : '没读出头版结果'}`);
    }
    if (parsed) {
      const bySource = new Map(job.picked.map(x => [x.source, x]));
      for (const site of next.sites) for (const list of site.lists) for (const p of list.posts) {
        const hit = job.picked.find(x => x.site === site.id && x.title === p.title);
        if (hit && parsed.items[hit.source]) p.summary = parsed.items[hit.source];
      }
      next.overview = parsed.overview.map(o => ({ text: o.text, refs: o.sources.map(src => bySource.get(src)).filter(Boolean).map(x => ({ site: x.site, title: x.title })) }));
      next.summaryAt = this.now();
      next.summaryBy = job.viaInterface ? (job.viaLabel || '公司模型接口') : 'CodeAgent';
      next.summaryNote = parsed.dropped ? `AI 写的内容里有 ${parsed.dropped} 条对不上帖子，已删掉。` : '';
    } else {
      next.summaryNote = error ? `AI 摘要没写完（${short(error, 80)}），下面是热帖列表。` : 'AI 的回答读不出来，下面是热帖列表。';
    }
    this.write(`forum-${job.day}.json`, next);
    this.changed();
  }

  // ---- 免密登录（只在用户点按钮时，2026-12-02 改）：不再弹 Hub 自己的登录窗口（公司 xGate 免密在里面不生效），
  // 直接用无头 Edge（复用本机 Edge 登录状态）把这个站重新读一次；还停在登录页时，错误里带 xGate 体检的提醒。
  async login(siteId) {
    const site = S.siteById(siteId);
    if (!site) throw new Error('不认识这个站点');
    const base = this.bases()[site.id];
    if (!base) throw new Error('还不知道公司站点的域名：先在「设置」里填');
    if (this.logins[site.id] === 'waiting') return { ok: true, state: 'waiting' };
    // 本机没有 Edge 或没有 Edge 用户资料（没用过 Edge）：退回原来的 Hub 登录窗口，照旧能登录（审查 P1-1）。
    if (this.deps.browser?.login && !this.edgeUsable()) return this.hubWindowLogin(site, base);
    this.logins[site.id] = 'waiting';
    this.loginSince = { ...(this.loginSince || {}), [site.id]: Date.now() };
    this.loginErrors[site.id] = '';
    this.changed();
    const readOnce = async () => {
      await this.sync({ sites: [site.id], reason: 'login' });
      // 正在同步时，这个站排进下一轮（pendingLoginSites）：等它也跑完。
      for (let i = 0; i < 3 && this.syncing; i += 1) await this.syncing.catch(() => {});
      return this.latest()?.sites?.find(x => x.id === site.id);
    };
    void (async () => {
      let e;
      // w3 登录中心在用且没登录：Edge 取数会被它直接挡回「要登录」，重读没用；就地弹 w3 登录小窗，登上后自动重读（2026-12-08）。
      if (this.deps.w3NeedLogin?.() && this.deps.w3LoginThen) {
        this.loginWindow = { ...(this.loginWindow || {}), [site.id]: true };
        this.changed();
        const reread = () => { this.loginWindow[site.id] = false; this.changed(); return readOnce(); };
        const r = await this.deps.w3LoginThen('forum', reread).finally(() => { this.loginWindow[site.id] = false; });
        if (!r.ok) { this.logins[site.id] = 'closed'; this.loginErrors[site.id] = r.error || 'w3 没有登录上'; return; }
        e = r.value;
      } else e = await readOnce();
      // Edge 这次没起来：偶发（排队、内存、取消）先再试一次；仍起不来就退回原来的 Hub 登录窗口（复审 P2）。
      if (e?.edgeUnavailable && require('../company-xgate').transientEdgeError(e.edgeError)) e = await readOnce();
      if (e?.edgeUnavailable && (e.needsLogin || e.openFailed) && this.deps.browser?.login) {
        this.logins[site.id] = 'closed';
        this.hubWindowLogin(site, base);
        return;
      }
      // 登录成功 = 不再停在登录页（页面改版、没认出热帖之类另有提示，不算登录失败）。
      const loggedIn = !!e && !e.needsLogin && !e.openFailed;
      this.logins[site.id] = loggedIn ? 'ok' : 'closed';
      this.loginErrors[site.id] = loggedIn ? '' : (e?.error || '没能免密登录');
    })().catch(error => { this.logins[site.id] = 'closed'; this.loginErrors[site.id] = error.message; })
      .finally(() => this.changed());
    return { ok: true, state: 'waiting' };
  }

  // 只有本机体检明确说 Edge 用不了才退回登录窗口；体检本身出错按能用处理（照新路线走，不弹窗）。
  edgeUsable() {
    try { return this.deps.edgeReady ? this.deps.edgeReady()?.ok !== false : true; } catch { return true; }
  }
  // 原来的登录路径：弹 Hub 自己浏览器分区的窗口，登录好了自动关掉并重新同步这个站，之后先走 Hub 窗口。
  hubWindowLogin(site, base) {
    const entry = S.entryUrl(site, base, this.domain().domain, this.deps.env || process.env);
    this.loginWindow = { ...(this.loginWindow || {}), [site.id]: true };
    this.logins[site.id] = 'waiting';
    this.loginSince = { ...(this.loginSince || {}), [site.id]: Date.now() };
    this.loginErrors[site.id] = '';
    this.changed();
    void Promise.resolve().then(() => this.deps.browser.login({ url: entry, base, site: site.id, title: `登录${site.name}（AI Hub 帖子）` }))
      .then(r => {
        this.logins[site.id] = r && r.ok ? 'ok' : 'closed';
        this.loginErrors[site.id] = r?.error || (r && r.ok ? '' : '登录窗口关掉了，没有登录完成；需要时再点一次。');
        if (r?.reason === 'already-open') {
          const other = S.siteById(r.site)?.short || '另一个站点';
          this.loginErrors[site.id] = `${other}的登录窗口还开着，先在那边登录或关掉，再试一次。`;
        }
        if (r && r.ok) { this.saveState({ route: 'hub' }); return this.sync({ sites: [site.id], reason: 'login' }); }
        return null;
      })
      .catch(error => { this.logins[site.id] = 'closed'; this.loginErrors[site.id] = error.message; })
      .finally(() => { this.loginWindow[site.id] = false; this.changed(); });
    return { ok: true, state: 'waiting', viaWindow: true };
  }

  // 摘要由谁写（界面如实显示）：先走接口时写接口名，否则写 CodeAgent；路线从运行时取，只读不发请求。
  // 快照是按另一个站点域名抓的（快照里记了当时的域名）。
  domainMoved(snap) {
    const was = snap && snap.domain && snap.domain.domain;
    const now = this.domain().domain;
    return !!(was && now && was !== now);
  }
  aiRoute() {
    try { return require('../feature-route-label').describe('forum', { runtime: this.deps.runtime ?? null, legacy: 'CodeAgent' }); }
    catch { return { via: 'legacy', label: 'CodeAgent' }; }
  }
  status() {
    const s = this.settings(), snap = this.latest(), dom = this.domain();
    return { ok: true, now: this.now(), day: dayKey(this.now()), settings: s, domain: dom.domain, domainFrom: dom.from,
      sites: S.SITES.map(x => ({ id: x.id, name: x.name, short: x.short, base: this.bases()[x.id] || '', login: this.logins[x.id] || null, loginSince: this.loginSince?.[x.id] || 0, loginWindow: !!this.loginWindow?.[x.id], loginError: this.loginErrors[x.id] || '' })),
      snapshot: snap, today: !!(snap && snap.day === dayKey(this.now())), needsRefresh: !!(snap && snap.day === dayKey(this.now()) && (snap.extractionVersion !== X.EXTRACTION_VERSION || this.domainMoved(snap))), syncing: !!this.syncing, progress: this.progress, syncError: this.syncError, archiveVer: this.archiveVer || 0,
      route: this.state().route || '', aiRoute: this.aiRoute(), job: this.job ? { sentAt: this.job.sentAt || null } : null, nextSyncAt: this.nextSyncAt(s), session: this.state().sessionId || null,
      weclaw: (() => { try { return this.deps.weclaw ? this.deps.weclaw.status() : null; } catch { return null; } })() };
  }
}

module.exports = { CompanyForum, PURPOSE, DEFAULT_SETTINGS, INSTRUCTIONS, KEEP_CHOICES, dayKey };
