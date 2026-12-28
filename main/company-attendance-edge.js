'use strict';
// 把本机 Edge 默认用户的登录状态（Local State + Cookies + Preferences）复制到一个临时目录，用无头 Edge 打开考勤页，
// 点「打卡记录」，经调试协议截下打卡记录接口（queryClockRecord / queryCardRecord）的 JSON 响应（最近 8 天，一天一条）。
//   - 不改用户自己的 Edge 资料，不弹窗（--headless=new + windowsHide），结束即删临时目录；
//   - 打卡明细接口的请求体是加密串，所以不自己拼请求，只让页面自己取、旁路接住。
const fs = require('fs');
const path = require('path');
const { launchHeadlessEdge, connectCdp, findEdge, markOwner, OWNER_FILE } = require('./edge-headless');
const { CARD_API, extractCardRecords, looksLikeCardRecords } = require('../core/company-attendance/service');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const HOLIDAY_API = /queryHolidayCalendarDetails/;
const KEEP_API = /attendanceCompanion|attendanceDocument/;
const extras = require('../core/company-attendance/extras');
// 读到打卡记录后，再点一次日历的「上个月」：页面会自己请求上个月的单据与月度统计（月初补交的请假、公干才能算进上个月）。
const CLICK_PREV_MONTH = `(() => { const b = [...document.querySelectorAll('button.prev-btn')].find((x) => x.offsetParent && !x.disabled); if (!b) return false; b.click(); return true; })()`;
// 要等的「上个月」：点之前已见到的最晚月份（单据或统计）的前一个月；一个都没见到时按本机当月算。
function prevMonthOf(extra, now = new Date()) {
  const seen = [...extra.forms.map((f) => String(f.range?.[0] || '').slice(0, 7)), ...extra.stats.map((x) => x.month)].filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
  const base = seen.length ? seen[seen.length - 1] : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const [y, m] = base.split('-').map(Number);
  const d = new Date(y, m - 2, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

// findEdge / markOwner 统一放在 edge-headless.js（2026-11-19 生命周期层），这里转出给老调用方。
// 复制本机 Edge 的登录状态到临时资料（考勤、帖子共用）。2026-12-06 修：以前写死只拷 Default、一个都没拷到就直接报错放弃，
// 公司账号在「Profile 1」或 Edge 开着锁住 Cookies 的人就此用不了无头 Edge。现在按 Local State 的 profile.last_used 选资料
// （与门户待办、内源同一套 copyLogin），拷不到也照样用空白资料起 Edge，靠公司单点登录与 xGate 免密登录。
function copyProfile(tmp, env = process.env) {
  const src = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
  if (!fs.existsSync(src)) return { copied: 0, blank: true, error: '本机没有 Edge 用户资料' };
  const info = require('./company-edge-capture').copyLogin(tmp, env);
  return { copied: info.copied, profile: info.profile, cookies: info.cookies, blank: !info.copied };
}

async function getJson(url) { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); return r.json(); }

// 公司单点登录常先闪一下登录页再自动跳回（11-08 公司真机：一见密码框就判「需要登录」是误判），
// 所以登录页要连续停留这么久才算真的要登录。
const LOGIN_GRACE_MS = 25000;
const PAGE_STATE = `(() => { const t = document.body ? document.body.innerText : '';
  const errorPage = location.protocol === 'chrome-error:' || location.host === 'chromewebdata';
  return { host: location.host, path: (location.pathname + location.hash).slice(0, 60), title: document.title.slice(0, 40), textLength: t.length, hasPassword: !!document.querySelector('input[type=password]'), hasQr: /扫码登录|二维码/.test(t.slice(0, 3000)), hasCardTab: t.includes('打卡记录'),
    errorPage, netError: errorPage ? ((t.match(/(?:^|[^A-Z_])((?:ERR|DNS_PROBE)_[A-Z_]+)/) || [])[1] || '') : '' }; })()`;
// 停在 Edge 自己的「无法访问此页面」错误页（断网、没连内网、代理出错）：停够这么久就直接报网络原因，不再空等到 90 秒（审查 P1-2）。
const ERROR_PAGE_MS = 8000;
const netCode = (t) => String(t || '').replace(/^net::/, '').trim();
// 本机 Edge 能不能用来免密：装了 Edge、且有可复制的用户资料（Local State / Cookies / Preferences 至少一个）。
// 不能用时，「登录」按钮退回原来的 Hub 登录窗口（审查 P1-1：没用过 Edge 的人不能因此登不上）。
function edgeReady(env = process.env, find = findEdge) {
  // 2026-12-06 / 2026-12-25：w3 登录中心开着时直接走内置登录分区，不依赖本机外部 Edge 或其用户资料（设计审 Antigravity P1-5）。
  if (find === findEdge && require('./w3-login-route').centerEnabled()) return { ok: true };
  if (!find(env)) return { ok: false, reason: '本机没有找到 Edge' };
  if (require('./w3-login-route').centerEnabled()) return { ok: true };
  const src = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'User Data');
  if (!['Local State', 'Default/Network/Cookies', 'Default/Preferences'].some((f) => fs.existsSync(path.join(src, f)))) return { ok: false, reason: '本机没有 Edge 用户资料' };
  return { ok: true };
}
// 超时没认出打卡记录时，留一份「页面停在哪」的摘要写进失败原因（2026-12-17 考勤页读取失败排查：以前只说「没有出现打卡记录」，
// 看不出是停在登录页、空白页还是考勤页改版）。审查 P0：不输出页面原文——标题和标签只报命中了下面哪些固定界面词，
// 路径只留纯字母段，接口只留纯字母的末两段，状态只留 3 位数字或固定错误名（不会带出姓名、工号、令牌）。
const UI_WORDS = ['打卡记录', '我的考勤', '考勤', '登录', '扫码', '验证码', '二次验证', '无权限', '没有权限', '系统维护', '系统升级', '系统繁忙', '系统错误', '系统异常', '维护', '升级', '稍后', '网络', '超时',
  '出错', '错误', '异常', '失败', '公告', '通知', '新版', '旧版', '刷新', '重试', '首页', '非雇员服务时长', '我的申请', '工作日历'];
const PAGE_DIAG = `(() => { const words = ${JSON.stringify(UI_WORDS)};
  const t = document.body ? document.body.innerText : ''; const title = document.title || '';
  return { labels: words.filter((w) => t.includes(w)).slice(0, 10), titleWords: words.filter((w) => title.includes(w)).slice(0, 3) }; })()`;
// 路径段复用考勤服务的 maskPath（复审 P0：纯字母的姓名拼音、令牌单看字符种类分不出）：只有能整段拆成常见接口用词的段原样保留，
// 紧跟身份名词（user、session、profile…）的段和拆不开的段都换成 *。
const maskSegs = (segs) => require('../core/company-attendance/service').maskPath(segs);
const KNOWN_HOST = /^(hr|login|sso|uniportal|w3login|w3|kwe|portal)$/;
const hostTag = (h) => { const first = String(h || '').split('.')[0].toLowerCase(); return KNOWN_HOST.test(first) ? first : '其他'; };
// 页面路径：路径段 + 哈希路由（去掉 ? 之后的参数），逐段过 maskPath。
const cleanPath = (p) => { const [pathPart, hash = ''] = String(p || '').split('#'); const segs = (v) => maskSegs(v.split('?')[0].split('/').filter(Boolean)).join('/');
  return `/${segs(pathPart)}${hash ? '#/' + segs(hash) : ''}`.slice(0, 60); };
const shortApi = (u) => { try { const x = new URL(u); return `${hostTag(x.host)}:${maskSegs(x.pathname.split('/').filter(Boolean)).slice(-2).join('/')}`; } catch { return '?'; } };
// 页面明说系统出错、维护（复审 P1：登录主机返回 200 的维护页不能当成要登录）。
// 复核 r3：只认明确的系统故障短语；二次验证页上常见的「稍后」「错误」不算（验证码已发送请稍后、验证码错误）。
const SYS_WORDS = ['系统维护', '系统升级', '系统繁忙', '系统错误', '系统异常'];
const subNetErr = (t) => { const m = String(t || '').match(/ERR_([A-Z_]{2,40})/); return m ? m[1].toLowerCase() : '失败'; };
// 单点登录相关主机：连续停留够登录宽限期（且没有密码框：免密没走完或要二次验证）才算「要登录」。
const LOGIN_HOST = /^(login|sso|uniportal|w3login)\./i;
const CLICK_CARD = `(() => { const els = [...document.querySelectorAll('a,button,span,div,li')].filter(e => e.childElementCount === 0 && (e.innerText || '').trim() === '打卡记录');
  if (!els.length) return false; els[0].click(); return true; })()`;

/* 返回 { ok, records, holidays, needsLogin, error, via:'edge', unavailable }
   unavailable：Edge 根本没用上（没装、没资料、没起来），页面没打开过——调用方据此决定退到 Hub 窗口，且不把这次算成「停在登录页」或「页面失败」。
   launch / connect / fetchJson 只给测试替换，正式调用用默认值。
   alsoHicampus(hrResult)（2026-12-10 园区门禁估算）：HR 读成功后调一次；返回 { url, ranges } 时不关 Edge、不再起第二个，
   就在这个已经单点登录过的页面里顺路打开园区门户查门禁，结果挂在 result.hicampus（失败不影响 HR 结果）；返回空就照常关。 */
async function captureWithEdge({ url, timeoutMs = 90000, loginGraceMs = LOGIN_GRACE_MS, pollMs = 2000, errorPageMs = ERROR_PAGE_MS, logger = console, env = process.env, signal = null,
  launch = launchHeadlessEdge, connect = connectCdp, fetchJson = getJson, find = findEdge, edgeWaitMs, hicampus = null, alsoHicampus = null, hicampusMs = 60000 } = {}) {
  if (hicampus) return require('./company-attendance-hicampus').captureHicampus({ url, ranges: hicampus.ranges || [], timeoutMs, logger, env, signal, launch, connect, fetchJson, find, edgeWaitMs });
  const result = { ok: false, via: 'edge', records: null, holidays: null, needsLogin: false, error: '', unavailable: false };
  // 班次、请假公干单据、月度统计（core/company-attendance/extras.js）：页面自己加载的，顺带接住；没有也不影响打卡记录。
  const extra = { shift: null, forms: [], stats: [] };
  const posts = new Map();
  if (!find(env)) { result.error = '本机没有找到 Edge'; result.unavailable = true; return result; }
  let edge = null, cdp = null, navigated = false;
  try {
    // 最长运行时间 = 取数期限 + 1 分钟余量：页面卡死、调试协议没回应时由登记层按 PID 收掉整棵 Edge（2026-11-19 压测：以前会一直挂到 Hub 退出）。
    edge = await launch({ purpose: '考勤取数', tag: 'hub-attendance', env, logger, signal, waitMs: edgeWaitMs, maxLifeMs: timeoutMs + 60000 + (alsoHicampus ? hicampusMs : 0),
      prepare: tmp => { copyProfile(tmp, env); } }); // 拷不到就用空白资料，靠单点登录与免密（不再直接放弃）
    const deadline = Date.now() + timeoutMs;
    let page = null;
    for (let i = 0; i < 20 && !page; i += 1) {
      try { page = (await fetchJson(`http://127.0.0.1:${edge.port}/json/list`)).find((t) => t.type === 'page'); } catch { /* 还没起来 */ }
      if (!page) await delay(300);
    }
    if (!page) throw new Error('无头 Edge 没有启动');
    const watch = new Map(), xhr = new Map(), badApis = [];
    let docStatus = 0;
    const addBad = (x) => { if (badApis.length < 6 && !badApis.includes(x)) badApis.push(x); };
    let send = null, hcListen = null;
    cdp = await connect(page.webSocketDebuggerUrl, { onEvent: async (m) => {
      if (hcListen) hcListen(m);
      if (m.method === 'Network.requestWillBeSent') {
        const r = m.params.request || {};
        if (/^(XHR|Fetch)$/.test(String(m.params.type || '')) && xhr.size < 400) xhr.set(m.params.requestId, String(r.url || ''));
        if (KEEP_API.test(String(r.url || '')) && r.postData) posts.set(m.params.requestId, String(r.postData).slice(0, 2000));
      } else if (m.method === 'Network.loadingFailed' && xhr.has(m.params.requestId)) {
        if (!m.params.canceled) addBad(`${shortApi(xhr.get(m.params.requestId))} ${subNetErr(m.params.errorText)}`);
        xhr.delete(m.params.requestId);
      } else if (m.method === 'Network.responseReceived') {
        const u = String(m.params.response?.url || '');
        const code = Number(m.params.response?.status || 200);
        if (xhr.has(m.params.requestId)) { if (code >= 400) addBad(`${shortApi(u)} ${code}`); xhr.delete(m.params.requestId); }
        // 主文档（含单点登录页）的 HTTP 状态：5xx/4xx 时停在登录主机不算「要登录」，按系统出错报（审查 P2-1）。
        if (m.params.type === 'Document') docStatus = code >= 400 ? code : 0;
        if (KEEP_API.test(u) && /json/i.test(m.params.response?.mimeType || '') && code >= 200 && code < 300) watch.set(m.params.requestId, u);
      } else if (m.method === 'Network.loadingFinished' && watch.has(m.params.requestId)) {
        const u = watch.get(m.params.requestId); watch.delete(m.params.requestId);
        const post = posts.get(m.params.requestId); posts.delete(m.params.requestId);
        const b = await send('Network.getResponseBody', { requestId: m.params.requestId });
        try {
          const text = b.result.base64Encoded ? Buffer.from(b.result.body, 'base64').toString('utf8') : b.result.body;
          const json = JSON.parse(text);
          if (CARD_API.test(u)) {
            const recs = extractCardRecords(json);
            if (recs) result.records = recs;
            // 接口回了业务错误（没有逐日数组或明确业务失败包）：记下状态码，失败原因里能看出是考勤系统那边出错。
            else addBad(`${shortApi(u)} 返回无数据${/^\d{3}$/.test(String(json?.status)) ? '（' + json.status + '）' : ''}`);
          } else if (!result.records && !HOLIDAY_API.test(u)) {
            const cand = extractCardRecords(json);
            if (looksLikeCardRecords(cand)) result.records = cand;
          }
          if (HOLIDAY_API.test(u)) result.holidays = Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : null);
          try { extras.collect(extra, u, json, post); } catch { /* 补充数据认不出不影响打卡记录 */ }
        } catch { /* 不是 JSON */ }
      }
    } });
    send = cdp.send;
    await send('Network.enable');
    await send('Page.enable');
    const nav = await send('Page.navigate', { url });
    navigated = true;
    let netError = netCode(nav?.result?.errorText);
    let st = {}, clicked = false, loginSince = 0, loginHostSince = 0, stuck = 0, errorSince = netError ? Date.now() : 0;
    // 域名解析不到（不在内网、域名不对）：导航当场就知道，等多久都一样，直接报（复审 P1）。
    if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(netError)) { result.netError = netError; result.error = `考勤页没有打开（${netError}）`; }
    while (!result.error && Date.now() < deadline) {
      await delay(pollMs);
      if (signal?.aborted) { result.error = '已取消'; break; }
      if (cdp.closed || edge.closed) { result.error = '和无头 Edge 的连接断了'; break; }
      const raw = await send('Runtime.evaluate', { expression: PAGE_STATE, returnByValue: true });
      if (raw?.timeout) { stuck += 1; if (stuck >= 3) { result.error = '考勤页没有响应（页面卡住）'; break; } continue; }
      stuck = 0;
      st = raw?.result?.result?.value || {};
      if (st.errorPage || (netError && !st.host)) {
        errorSince = errorSince || Date.now();
        // 导航时 Edge 直接给的错误（如 ERR_NAME_NOT_RESOLVED）比错误页文字里的（如 DNS_PROBE_FINISHED_NXDOMAIN）更准，优先用它（复审 P1）。
        netError = netError || st.netError;
        if (Date.now() - errorSince >= errorPageMs) { result.netError = netError; result.error = `考勤页没有打开（停在 Edge 的错误页${netError ? '，' + netError : ''}）`; break; }
        continue;
      }
      errorSince = 0;
      loginHostSince = LOGIN_HOST.test(String(st.host || '')) ? (loginHostSince || Date.now()) : 0;
      if (st.hasPassword || st.hasQr) {
        loginSince = loginSince || Date.now();
        if (Date.now() - loginSince >= loginGraceMs) { result.needsLogin = true; result.error = `需要登录（停在 ${st.host || '登录页'}）`; break; }
        continue;
      }
      loginSince = 0;
      if (!clicked && st.hasCardTab) {
        clicked = !!(await send('Runtime.evaluate', { expression: CLICK_CARD, returnByValue: true }))?.result?.result?.value;
      }
      if (result.records) {
        // 当月单据通常在打卡记录之前就到了；再点一次「上个月」，最多再等 6 秒接上个月的单据和统计（取不到就算了）。
        const target = prevMonthOf(extra);
        let prev = false;
        try { prev = (await send('Runtime.evaluate', { expression: CLICK_PREV_MONTH, returnByValue: true }))?.result?.result?.value === true; } catch { /* 没有日历按钮 */ }
        const arrived = () => extra.forms.some((f) => String(f.range?.[0] || '').startsWith(target)) && extra.stats.some((x) => x.month === target);
        const until = Math.min(deadline, Date.now() + (prev ? 6000 : 0));
        while (prev && Date.now() < until && !arrived() && !signal?.aborted && !cdp.closed && !edge.closed) await delay(250);
        break;
      }
    }
    if (extra.shift || extra.forms.length || extra.stats.length) result.extras = extra;
    if (result.records) { result.ok = true; result.error = ''; }
    else if (result.error) { /* 已写明原因 */ }
    else if (errorSince || st.errorPage) {
      // 期限前不足 8 秒才落到 Edge 错误页：仍按「没打开」报网络原因，不算页面认不出（审查 P1-2）。
      result.netError = netError || st.netError || 'ERR_FAILED';
      result.error = `考勤页没有打开（停在 Edge 的错误页${netError ? '，' + netError : ''}）`;
    } else if (!result.needsLogin && loginSince) { result.needsLogin = true; result.error = `需要登录（停在 ${st.host || '登录页'}）`; }
    else if (!result.needsLogin) {
      // 页面停在哪：只取固定界面词（3 秒上限，连接断了不取）。
      let d = {};
      if (!cdp.closed && !edge.closed && !signal?.aborted) {
        try { d = (await Promise.race([send('Runtime.evaluate', { expression: PAGE_DIAG, returnByValue: true }), delay(3000).then(() => null)]))?.result?.result?.value || {}; } catch { /* 取不到就不带 */ }
      }
      const labels = Array.isArray(d.labels) ? d.labels.filter((w) => UI_WORDS.includes(w)) : [];
      const titleWords = Array.isArray(d.titleWords) ? d.titleWords.filter((w) => UI_WORDS.includes(w)) : [];
      const sysErr = [...labels, ...titleWords].some((w) => SYS_WORDS.includes(w));
      if (loginHostSince && !docStatus && !sysErr && Date.now() - loginHostSince >= loginGraceMs) {
        // 等满期限仍停在单点登录主机上（没有密码框：免密登录没走完、或要二次验证）：按「要登录」报，路由会换复制本机 Edge 登录态再试。
        result.needsLogin = true; result.error = `需要登录（停在 ${st.host}，免密登录没有完成）`;
      } else {
      // 考勤页打开了但认不出打卡记录：带上页面停在哪，路由据 pageMiss 换复制本机 Edge 登录态再读一次（只读，可安全重试）。
      const host = st.host ? hostTag(st.host) : '';
      const path0 = host ? cleanPath(st.path) : '';
      const where = [host ? `${host} ${path0}` : '', titleWords.length ? `标题含：${titleWords.join('、')}` : '',
        docStatus ? `页面返回 ${docStatus}` : '', labels.length ? `页面上有：${labels.join('、')}` : (st.textLength === 0 ? '页面是空白的' : '页面上没有认得的界面词'),
        badApis.length ? `出错的接口：${badApis.join('、')}` : ''].filter(Boolean).join('；');
      result.pageMiss = true;
      result.diag = { host, path: path0, titleWords, labels, badApis: badApis.slice() };
      result.error = (clicked ? '打开了打卡记录，但没收到数据' : '考勤页没有出现「打卡记录」') + (where ? `（${where}）` : '');
      }
    }
    if (result.ok && alsoHicampus && !signal?.aborted) {
      let req = null;
      try { req = await alsoHicampus(result); } catch { /* 算不出就不顺路取 */ }
      if (req && req.url && Array.isArray(req.ranges) && req.ranges.length) {
        try {
          result.hicampus = await require('./company-attendance-hicampus').captureHicampusOnCdp({ send, listen: (f) => { hcListen = f; }, closed: () => cdp.closed || edge.closed,
            url: req.url, ranges: req.ranges, deadline: Date.now() + hicampusMs, signal });
        } catch (e) { result.hicampus = { ok: false, error: e.message }; }
      }
    }
  } catch (e) {
    if (e.code === 'EDGE_YIELDED') result.yielded = true;
    result.error = e.message;
    if (!navigated) result.unavailable = true;
  } finally {
    // 按进程号结束整棵 Edge 进程树（只动自己启动的这一个）并删临时目录（登录状态副本）。
    cdp?.close();
    if (edge) await edge.close();
  }
  if ((edge?.yielded || result.yielded) && !result.ok && !signal?.aborted) return captureWithEdge({ ...arguments[0], edgeWaitMs: undefined });
  return result;
}

module.exports = { captureWithEdge, edgeReady, findEdge, copyProfile, markOwner, OWNER_FILE, CARD_API, HOLIDAY_API, KEEP_API, LOGIN_GRACE_MS };
