'use strict';
// 公司版「门户待办」（2026-11-12）：每天早上 6 点后在后台无头打开一次公司门户首页（同考勤），读回
// 待办、我的申请、任务数和公司文件各栏目，和上一次比出「新来的」「办完的」，交给桌宠提醒、助理简报和助理问答用。
//   - 默认关闭，用户在可选功能里手动开启；关着时不访问门户（main.js 不调 start()）；
//   - 取数只走无头 Edge（main/company-edge-capture.js）：公司电脑的安全客户端会自动完成单点登录，不用用户登录或填任何东西；
//   - 只读：只发首页自己会发的查询，不点审批、不提交表单；数据只留在本机 Hub 数据目录；
//   - 当天成功一次就不再自动访问，失败隔 1 小时再试；页面上的「刷新」随时手动取。
//   - 备用路线（2026-11-20）：无头 Edge 停在登录页（Edge 开着时 Cookie 复制不出、免密又没生效）时，页面给「在 Hub 里登录一次门户」，
//     用户在 Hub 自己的登录窗口（和论坛、考勤同一个登录分区）登录一次后，之后先用这份登录状态在 Hub 隐藏窗口里读；
//     读时发现又要登录了就作废这份登录、照原路线读，原路线也不行再提示。没在 Hub 里登录过的用户，取数与改前完全一样。
const fs = require('fs');
const path = require('path');
const { writeFileAtomic } = require('../atomic-write');
const { normalizeDomain } = require('../company-forum/sites');
const companyDomain = require('../company-domain');
const { collectScript } = require('./collect-script');
const model = require('./model');

const RETRY_MS = 60 * 60 * 1000;
const FIRST_DELAY_MS = 60 * 1000;
const TICK_MS = 5 * 60 * 1000;
const LOG_KEEP = 30;
const DAY_START_HOUR = 6;

function portalUrl(domain, env = process.env) {
  if (env.CLAUDE_HUB_W3_URL && env.CLAUDE_HUB_DATA_DIR) return env.CLAUDE_HUB_W3_URL;
  return domain ? `https://w3.${domain}/` : '';
}
// 首页最终落在 /next/index*.html；登录跳转途中会短暂经过同一类地址，由页面内的账号查询判定是否真的登录好了。
function readyUrlOf(url) {
  let origin = '';
  try { origin = new URL(url).origin; } catch { return /^$/; }
  return new RegExp('^' + origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/(next/index\\w*\\.html)?$');
}
// 读不到门户时归成几类（2026-11-19 反馈 3b80a678、群里「刷新多次、免密已开仍打不开」）：页面按类写清原因和下一步。
//   domain 没找到公司域名 · no-edge 本机没有 Edge · edge 后台浏览器没起来或中途断开 · login 停在登录页、没拿到账号
//   unreachable 门户页面没打开（网络 / 代理）· timeout 打开了但查询超时 · query 查询出错 · other 其他
// 卡在哪一步（#194，2026-12-06）：脱敏的步骤码写进日志、页面和一键反馈，下次同事一点反馈就能定位。
//   P<资料>  用了哪个 Edge 用户资料（D=Default、1..N=Profile N、-=没读到）
//   C1 复制到了 Cookies · C0:<错误码> 没复制到（EBUSY = Edge 开着占用）
//   L1 停在登录页（finalHost）· L1P 到了门户首页、页面上有密码框、账号接口没返回账号（#3059）· L2 进了门户但账号接口没返回账号 · N1 门户页面没打开 · T1 查询超时 · E1 后台 Edge 没起来 · Q1 查询出错 · X 其他
//   +B1 / +B0:<第二次的类型码> 空白配置（不带本机登录状态、靠 xGate / Windows 单点登录）再试的一次成功 / 也没成（如 B0:L1 仍停在登录页、B0:N1 页面没打开）
function stepCode(entry = {}) {
  const copy = entry.loginCopy || null;
  const profile = copy ? (copy.profile === 'Default' ? 'D' : /^Profile (\d+)$/.test(copy.profile || '') ? copy.profile.replace(/^Profile /, '') : '-') : '';
  const parts = [];
  if (copy?.shared) parts.push('W3');
  else if (copy) parts.push('P' + profile, copy.cookies ? 'C1' : 'C0' + (copy.cookiesError ? ':' + copy.cookiesError : ''));
  const kind = entry.kind || failureKind(entry);
  parts.push(({ login: entry.needsLogin ? (entry.onPortal ? 'L1P' : 'L1') : 'L2', 'w3-url': 'N2', unreachable: 'N1', timeout: 'T1', edge: 'E1', 'no-edge': 'E0', query: 'Q1', domain: 'D0' })[kind] || 'X');
  // （B 段的类型码见下）
  const kindCode = (k, needsLogin) => ({ login: needsLogin ? (entry.blankOnPortal ? 'L1P' : 'L1') : 'L2', unreachable: 'N1', timeout: 'T1', edge: 'E1', 'no-edge': 'E0', query: 'Q1', domain: 'D0' })[k] || 'X';
  if (entry.blankTried) parts.push(entry.blankTried === 'ok' ? 'B1' : 'B0' + (entry.blankKind ? ':' + kindCode(entry.blankKind, entry.blankNeedsLogin) : ''));
  return parts.join('-');
}
// 门户站点根本没打开（解析不到、连不上、超时），区别于停在登录页、查询出错。
function unreachableResult(r = {}) {
  if (r.needsLogin) return false;
  if (/^(DNS_PROBE|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ERR_CONNECTION_|ERR_ADDRESS_UNREACHABLE|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT)/.test(String(r.netError || ''))) return true;
  return /页面没有打开|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/.test(String(r.error || ''));
}
// 域名根本不存在（区别于超时、连不上：那可能只是门户一时没响应）。
const unresolvedResult = (r = {}) => !r.needsLogin && /DNS_PROBE|ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ENOTFOUND/.test(`${r.netError || ''} ${r.error || ''}`);
function failureKind(r = {}) {
  if (r.needsDomain) return 'domain';
  if (r.needsW3Url) return 'w3-url';
  const e = String(r.error || '');
  if (r.needsLogin || /页面还没登录好|没有返回账号/.test(e)) return 'login';
  if (/没有找到 Edge/.test(e)) return 'no-edge';
  if (/无头 Edge 启动失败|无头 Edge 没有启动|连接无头 Edge|和无头 Edge 的连接断了|没有可用的取数方式/.test(e)) return 'edge';
  if (/查询超时/.test(e)) return 'timeout';
  if (/页面没有打开/.test(e)) return 'unreachable';
  if (/查询出错|没有返回内容/.test(e)) return 'query';
  return 'other';
}
// 盘符路径（C:\Users\…、D:/…）和网络路径（\\server\…）换成占位。
function scrubPaths(text) {
  // 先把 Users\用户名（含空格）整段换掉，再把剩下的路径换成占位。
  return String(text).replace(/(Users|用户)[\\/][^\\/'"）)，。\r\n]+/gi, '$1\\<用户>')
    .replace(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s'"）)，。]*/g, '<路径>').replace(/\\\\[^\s'"）)，。]+/g, '<路径>');
}
function safeDiagnostic(value) {
  return scrubPaths(value).replace(/(\bhttps?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi, '$1');
}
// 登录窗口里判断「登录好了」：门户自己的账号查询返回了账号（同取数脚本的第一步）。
const LOGIN_DONE_SCRIPT = `fetch('/next/service/rest/my/w3account/v1/account/zh?profile=1&version=1&usergroup=1', { headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'include' })
  .then((r) => r.json()).then((a) => !!(a && a.uid)).catch(() => false)`;
const LOG_FILE = 'company-w3.log';
const LOG_MAX_BYTES = 128 * 1024;
function dayKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

class CompanyW3 {
  constructor(deps = {}) {
    this.deps = deps;
    this.dir = path.join(deps.dataDir, 'company-w3');
    this.timers = [];
    this.syncing = null;
  }
  file(name) { return path.join(this.dir, name + '.json'); }
  read(name, fallback) { try { const v = JSON.parse(fs.readFileSync(this.file(name), 'utf8')); return v == null ? fallback : v; } catch { return fallback; } }
  write(name, value) { fs.mkdirSync(this.dir, { recursive: true }); writeFileAtomic(fs, this.file(name), JSON.stringify(value, null, 1)); }
  now() { return this.deps.now ? this.deps.now() : new Date(); }

  // 门户域名按 w3 专用规则取（#1092）：合作方员工走合作方 w3 站点，其余同考勤、论坛（core/company-domain.js knownW3Domain）。
  settings() {
    const s = this.read('settings', {});
    const known = companyDomain.knownW3Domain(this.deps.dataDir, this.deps.accountEnv ? { env: this.deps.accountEnv } : {});
    return { domain: known.domain, domainFrom: known.from, auto: s.auto !== false, remind: s.remind !== false };
  }
  setSettings(patch = {}) {
    const s = this.read('settings', {});
    // 接受邮箱、域名或整段 w3 地址（https://w3.<域名>/…）：都存成域名；手填的值优先于自动回退记下的。
    if (patch.domain !== undefined) {
      const raw = String(patch.domain).trim();
      const host = raw.includes('@') ? raw.split('@').pop() : normalizeDomain(raw);
      const isUrl = /^https?:\/\//i.test(raw);
      // 整段地址但主机不是 w3. 开头：门户地址固定是 w3.<域名>，拼成 w3.<主机> 一定不对，这次不改域名（界面已先拦住并提示）。
      if (!(isUrl && !/^w3\./i.test(host))) {
        s.domain = isUrl || /^w3\./i.test(host) ? normalizeDomain(String(host).replace(/^w3\./i, '')) : normalizeDomain(host);
        delete s.autoDomain; delete s.autoFrom;
      }
    }
    if (patch.auto !== undefined) s.auto = !!patch.auto;
    if (patch.remind !== undefined) s.remind = !!patch.remind;
    this.write('settings', s);
    this.changed();
    return this.settings();
  }

  start() {
    this.stop();
    this.closed = false;
    if (this.deps.noTimer) return;
    this.timers.push(setTimeout(() => { void this.tick().catch(() => {}); }, FIRST_DELAY_MS));
    this.timers.push(setInterval(() => { void this.tick().catch(() => {}); }, TICK_MS));
  }
  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; }
  // 关掉功能：停定时器，并取消正在进行的取数（结果不写、不提醒）。
  close() { this.stop(); this.closed = true; this.abort?.abort(); }

  // 今天还没成功、已过早上 6 点、距上次尝试超过 1 小时：才自动访问（同考勤）。
  shouldRun() {
    if (!this.settings().auto) return false;
    const st = this.read('state', {});
    const now = this.now();
    if (now.getHours() < DAY_START_HOUR) return false;
    if (st.lastSuccessAt && dayKey(new Date(st.lastSuccessAt)) === dayKey(now)) return false;
    return !st.lastAttemptAt || now.getTime() - Date.parse(st.lastAttemptAt) >= RETRY_MS;
  }
  async tick() { if (this.shouldRun()) await this.sync({ reason: 'auto' }); }

  // 备用路线的登录记录单独存一个文件：登录窗口可能在取数途中完成，不能被取数结束时写回的 state 覆盖掉。
  hubLoginState() { return this.read('hub-login', {}); }
  // 「重试免密登录」（2026-12-02 改）：不再弹 Hub 自己的登录窗口（公司 xGate 免密在里面不生效），
  // 直接用无头 Edge（复用本机 Edge 登录状态）免密读一次；还停在登录页时结果里带 xGate 体检的提醒。
  async login() {
    const r = await this.sync({ reason: 'login' });
    return r && r.ok ? { ok: true } : { ok: false, needsLogin: !!r?.needsLogin, loginHint: r?.loginHint || null, error: r?.loginHint?.text || r?.error || '没能登录' };
  }
  // 用 Hub 窗口里保存的登录读一次；任何异常都当没读到，回到原路线（不影响原路线）。
  async readViaHub(url, signal) {
    const loginAt = this.hubLoginState().at;
    let r;
    try { r = await this.deps.hubRun({ url, readyUrl: readyUrlOf(url), script: collectScript(), accept: (v) => !!v?.login, signal, ...(this.deps.hubLoginGraceMs ? { loginGraceMs: this.deps.hubLoginGraceMs } : {}) }); } catch (e) { r = { ok: false, error: e.message }; }
    if (r?.ok) return r;
    // Hub 里的登录失效了：作废，之后照原路线读，原路线也不行页面再给登录按钮。
    // 只作废这次读时用的那份登录：读的途中用户又重新登录过，就不动新登录（审查 #1）。
    try { if (r?.needsLogin && !r.cancelled && !signal?.aborted && this.hubLoginState().at === loginAt) this.write('hub-login', { expiredAt: this.now().toISOString() }); } catch { /* 写不进就下次再判 */ }
    return { ok: false, error: r?.error || 'Hub 窗口没读到' };
  }

  sync({ reason = 'manual' } = {}) {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      const st = this.read('state', {});
      const at = this.now().toISOString();
      st.lastAttemptAt = at;
      this.write('state', st);
      this.changed();
      const url = portalUrl(this.settings().domain);
      let entry;
      if (!url) entry = { at, reason, ok: false, needsDomain: true, error: '没能自动找到公司域名：在设置里填一下你的公司邮箱就行' };
      else if (typeof this.deps.edgeRun !== 'function') entry = { at, reason, ok: false, error: '没有可用的取数方式' };
      else {
        let r, hubTried = '';
        // 只有用户在 Hub 里登录过门户才走这里；没登录过的用户这一段整个跳过，下面原路线与改前一字不差。
        if (this.hubLoginState().at && typeof this.deps.hubRun === 'function') {
          this.abort = new AbortController();
          const h = await this.readViaHub(url, this.abort.signal);
          if (this.closed) return { at, reason, ok: false, error: '功能已关闭，这次结果不保存' };
          if (h.ok) r = h; else hubTried = h.error;
        }
        if (!r) {
          this.abort = new AbortController();
          // 门户待办要过公司登录页拿 xGate 免密票据：带上放行本机网络访问的参数（2026-12-09，与登录中心、帖子一致）。
          const edgeOptions = { url, readyUrl: readyUrlOf(url), script: collectScript(), accept: v => !!v?.login, probeOnTarget: true, signal: this.abort.signal, extraArgs: ['--disable-features=LocalNetworkAccessChecks'] };
          const runEdge = async options => {
            try { return await this.deps.edgeRun({ ...edgeOptions, ...options }); }
            catch (e) { return { ok: false, error: e.message }; }
          };
          let target = { url, readyUrl: readyUrlOf(url) };
          r = await runEdge({ tag: 'hub-w3' });
          // 合作方 w3 站点打不开（解析不到 / 连不上 / 超时）：自动换主域名再试一次；通了就记下，之后都走主域名（#1092）。
          // 其他子公司后缀只在域名解析不到时才换（#3131）：真有自己门户的子公司，一次超时不能把它改走主门户。
          const tried = this.settings();
          if (!r.ok && !r.needsLogin && !r.paused && unreachableResult(r) && !this.closed && !this.abort.signal.aborted
            && (tried.domain === companyDomain.PARTNER_W3_DOMAIN || (tried.domainFrom !== 'settings' && unresolvedResult(r))) && companyDomain.DEFAULT_DOMAIN && tried.domain !== companyDomain.DEFAULT_DOMAIN) {
            const mainUrl = portalUrl(companyDomain.DEFAULT_DOMAIN);
            // 界面显示这一步（复审 P2）：「合作方站点打不开，正在改用主域名…」。
            this.syncStep = 'fallback'; this.changed();
            const alt = await runEdge({ tag: 'hub-w3-main', url: mainUrl, readyUrl: readyUrlOf(mainUrl) });
            if (alt?.ok || (alt?.needsLogin && !unreachableResult(alt))) {
              // 之后的「空白配置再试」也打主域名门户（第三轮复审 P1-2：显式传地址与 readyUrl，不靠继承）。
              target = { url: mainUrl, readyUrl: readyUrlOf(mainUrl) };
              const s = this.read('settings', {});
              if (!normalizeDomain(s.domain)) { s.autoDomain = companyDomain.DEFAULT_DOMAIN; s.autoFrom = 'fallback'; this.write('settings', s); }
              r = { ...alt, fellBack: companyDomain.DEFAULT_DOMAIN, tookMs: (r.tookMs || 0) + (alt.tookMs || 0) };
            } else if (unreachableResult(alt || {})) r = { ...r, needsW3Url: true, triedHosts: ['w3.' + tried.domain, 'w3.' + companyDomain.DEFAULT_DOMAIN], tookMs: (r.tookMs || 0) + (alt?.tookMs || 0) };
          }
          // 已授权的 Edge 路线仍停在登录页时，试一次全新资料，让 xGate 独立完成单点登录。
          if (!r.ok && r.needsLogin && !r.paused && !this.closed && !this.abort.signal.aborted) {
            this.syncStep = 'blank'; this.changed(); // 界面显示「正在不带登录状态再试…」
            const blank = await runEdge({ tag: 'hub-w3-blank', copyLoginState: false, url: target.url, readyUrl: target.readyUrl });
            if (blank?.paused) r = blank;
            else if (blank?.ok) r = { ...blank, blankTried: 'ok', loginCopy: r.loginCopy || null, ...(r.fellBack ? { fellBack: r.fellBack } : {}), tookMs: (r.tookMs || 0) + (blank.tookMs || 0) };
            else r = { ...r, blankTried: 'failed', blankKind: failureKind(blank || {}), blankNeedsLogin: !!blank?.needsLogin, blankOnPortal: !!blank?.onTarget, tookMs: (r.tookMs || 0) + (blank?.tookMs || 0) };
          }
        }
        if (this.closed) return { at, reason, ok: false, error: '功能已关闭，这次结果不保存' };
        const cur = r.ok ? model.normalize(r.value, at) : null;
        if (cur?.ok) {
          const snap = model.merge(this.read('snapshot', null), cur);
          const notices = this.settings().remind ? model.noticesFor(snap, this.now().getTime()) : [];
          this.write('snapshot', snap);
          if (typeof this.deps.publish === 'function') for (const n of notices) { try { this.deps.publish(n); } catch { /* 提醒发不出不影响取数 */ } }
          // 待办或申请没取全：快照照常并入（没取全的那类保留旧条目），但不算当天成功，1 小时后再取一次。
          const complete = !cur.partial.some((p) => /^(todo|apply)(:|$)/.test(p));
          entry = { at, reason, ok: true, complete, tookMs: r.tookMs || 0, todo: snap.todo.length, apply: snap.apply.length, added: snap.added.todo.length, done: snap.done.todo.length, newDocs: snap.added.docs.length, partial: snap.partial, notices: notices.length };
          if (r.via === 'hub') entry.via = 'hub';
          if (r.blankTried) { entry.blankTried = r.blankTried; entry.via = 'edge-blank'; }
          if (complete) st.lastSuccessAt = at;
          else st.lastPartialAt = at;
          if (r.fellBack) entry.fellBack = r.fellBack;
        } else entry = { at, reason, ok: false, needsLogin: !!r.needsLogin, ...(r.needsLogin && r.onTarget ? { onPortal: true } : {}), tookMs: r.tookMs || 0, error: safeDiagnostic(r.error || '门户没有返回账号信息'),
          ...(r.needsW3Url ? { needsW3Url: true, triedHosts: r.triedHosts } : {}), ...(r.fellBack ? { fellBack: r.fellBack } : {}),
          finalHost: safeDiagnostic(r.finalHost || ''), netError: safeDiagnostic(r.netError || ''), loginCopy: r.loginCopy || null,
          ...(r.blankTried ? { blankTried: r.blankTried } : {}), ...(r.blankKind ? { blankKind: r.blankKind, blankNeedsLogin: r.blankNeedsLogin, ...(r.blankOnPortal ? { blankOnPortal: true } : {}) } : {}) };
        if (hubTried && entry) entry.hubTried = safeDiagnostic(hubTried);
      }
      if (!entry.ok) { entry.kind = failureKind(entry); entry.step = stepCode(entry); }
      // 停在登录页：体检本机 xGate，提醒是没运行还是没打开 w3 免密登录（core/company-xgate.js）。
      if (!entry.ok && entry.kind === 'login') { try { entry.loginHint = await (this.deps.diagnoseLogin || require('../company-xgate').diagnoseLogin)(); } catch { /* 体检失败不影响 */ } }
      this.logLine(entry);
      st.log = [entry, ...(st.log || [])].slice(0, LOG_KEEP);
      st.lastResult = entry;
      this.write('state', st);
      return entry;
    })().finally(() => { this.syncing = null; this.syncStep = undefined; this.changed(); });
    return this.syncing;
  }

  // 每次取数一行写进 logs/company-w3.log（只记结果类别、停在哪个域名、耗时、登录状态复制情况，不记待办内容），一键反馈会带上最近的日志。
  logLine(entry) {
    try {
      const dir = path.join(this.deps.dataDir, 'logs'), file = path.join(dir, LOG_FILE);
      fs.mkdirSync(dir, { recursive: true });
      try { if (fs.statSync(file).size > LOG_MAX_BYTES) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(-LOG_MAX_BYTES / 2).replace(/^[^\n]*\n/, ''), 'utf8'); } catch { /* 还没有日志 */ }
      const { at, reason, ok, kind, complete, tookMs, loginCopy, needsLogin, via, step, blankTried, blankKind } = entry;
      const logText = (value, limit) => value ? safeDiagnostic(value).slice(0, limit) : undefined;
      const finalHost = logText(entry.finalHost, 120);
      const netError = logText(entry.netError, 120);
      const hubTried = logText(entry.hubTried, 120);
      const error = logText(entry.error, 200);
      fs.appendFileSync(file, JSON.stringify({ at, reason, ok, kind, step, blankTried, blankKind, complete, tookMs, error, finalHost, netError, needsLogin, loginCopy, via, hubTried, domainFrom: this.settings().domainFrom }) + '\n', 'utf8');
    } catch { /* 日志写不进不影响取数 */ }
  }
  snapshot() { return this.read('snapshot', null); }
  status() {
    const st = this.read('state', {});
    const snap = this.snapshot();
    const now = this.now().getTime();
    const withAge = (list) => (list || []).map((x) => ({ ...x, ageDays: model.ageDays(x.time, now) }));
    const settings = this.settings(); // 一次状态查询只算一次（界面可见时每 20 秒查一次）
    return {
      ok: true, syncing: !!this.syncing, syncStep: this.syncing ? this.syncStep : undefined, settings, url: portalUrl(settings.domain),
      lastResult: st.lastResult || null, lastSuccessAt: st.lastSuccessAt || null, lastAttemptAt: st.lastAttemptAt || null, log: (st.log || []).slice(0, 10),
      me: snap?.me ? { name: snap.me.name, deptCode: snap.me.deptCode, area: snap.me.area } : null,
      counts: snap?.counts || null, todo: withAge(snap?.todo), apply: withAge(snap?.apply), docs: snap?.docs || {}, docLabels: model.DOC_LABELS,
      added: snap?.added || null, done: snap?.done || null,
      // 备用登录：available 这个版本有 Hub 登录窗口；at 在 Hub 里登录过的时间；expiredAt 那份登录失效的时间。
      hubLogin: { available: typeof this.deps.hubLogin === 'function', at: this.hubLoginState().at || null, expiredAt: this.hubLoginState().expiredAt || null },
    };
  }
  briefLines() { return model.briefLines(this.snapshot(), this.now().getTime()); }
  // 给助理问答用的纯文字：待办、申请、近期讲话各列几条，带链接。
  digestText({ max = 12 } = {}) {
    const s = this.status();
    if (!s.lastSuccessAt) return '还没有读到门户数据（功能刚开启，或公司网络暂时打不开门户）。';
    const at = new Date(s.lastSuccessAt), two = (n) => String(n).padStart(2, '0');
    const lines = [`门户数据读取于 ${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}。`, `待办 ${s.todo.length} 条：`];
    for (const x of s.todo.slice(0, max)) lines.push(`- [${x.app}] ${x.title.slice(0, 120)}（${x.time.slice(0, 10)}，已挂 ${x.ageDays ?? '?'} 天${x.from ? '，来自 ' + x.from : ''}）${x.url}`);
    lines.push(`我提的申请 ${s.apply.length} 条：`);
    for (const x of s.apply.slice(0, max)) lines.push(`- [${x.app}] ${x.title.slice(0, 120)}（${x.time.slice(0, 10)} 提交，${x.ageDays ?? '?'} 天${x.handler ? '，当前处理人 ' + x.handler : ''}）${x.url}`);
    const sp = (s.docs.policy || []).slice(0, 5);
    if (sp.length) { lines.push('近期公司讲话：'); for (const d of sp) lines.push(`- ${d.date.slice(0, 10)} ${d.title.slice(0, 80)} ${d.url}`); }
    return lines.join('\n');
  }
  changed() { try { this.deps.onChanged?.(); } catch { /* 界面没开 */ } }
}

module.exports = { CompanyW3, portalUrl, readyUrlOf, failureKind, unreachableResult, stepCode, scrubPaths, DAY_START_HOUR, LOGIN_DONE_SCRIPT };
