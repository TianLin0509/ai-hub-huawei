'use strict';
// 考勤「园区门禁估算」取数（2026-12-10，第一版 A 历史回填 + B 今日首卡）：
// 无头 Edge（或 w3 登录中心的临时页面）打开智慧园区门户，门户初始化时自己会发一次 queryHisSwipeRecord_HWAndNoEmp，
// 旁路记下它的请求头（csrf-token）后，在同一页面里按需要的时段只读重放查询（POST {pageNo,pageSize,startTime,endTime}）。
//   - 只读：只查自己的通行记录，不提交任何东西；
//   - 页面里就把每条记录削成 { 时间, 是否通行成功 } 两个字段再交回，地点、工号、卡号不出页面；
//   - 交回调用方的只有按天汇总（最早、最晚一次与次数），见 core/company-attendance/hicampus.js。
// 绿区实测（2026-12-10）：pageSize=3000 一次能拉回今年全部（2078 条）；pageSize=1000 偶发回 0 条，所以用 3000 并按 total 翻页兜底。
const H = require('../core/company-attendance/hicampus');
const { launchHeadlessEdge, connectCdp, findEdge } = require('./edge-headless');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const LOGIN_GRACE_MS = 25000;
const PAGE_STATE = `(() => { const t = document.body ? document.body.innerText : '';
  const errorPage = location.protocol === 'chrome-error:' || location.host === 'chromewebdata';
  return { host: location.host, hasPassword: !!document.querySelector('input[type=password]'), hasQr: /扫码登录|二维码/.test(t.slice(0, 3000)), errorPage }; })()`;
const SKIP_HEADER = /^(host|content-length|cookie|accept-encoding|connection|origin|referer|user-agent|sec-|:)/i;

async function getJson(url) { const r = await fetch(url, { signal: AbortSignal.timeout(3000) }); return r.json(); }

// 在页面里查一个时段（翻页直到拿全或到上限），只交回 [时间, 通行结果] 与 total。
function queryScript(tpl, from, to) {
  const headers = Object.fromEntries(Object.entries(tpl.headers || {}).filter(([k]) => !SKIP_HEADER.test(k)));
  return `(async () => {
    const out = { rows: [], total: null, pages: 0 };
    for (let pageNo = 1; pageNo <= ${H.MAX_PAGES}; pageNo += 1) {
      const r = await fetch(${JSON.stringify(tpl.url)}, { method: 'POST', credentials: 'include', headers: ${JSON.stringify(headers)},
        body: JSON.stringify({ pageNo, pageSize: ${H.PAGE_SIZE}, startTime: ${JSON.stringify(H.fmtTime(from, false))}, endTime: ${JSON.stringify(H.fmtTime(to, true))} }) });
      if (!r.ok) return { error: 'HTTP ' + r.status, ...out };
      let j = null; try { j = await r.json(); } catch { return { error: '不是 JSON', ...out }; }
      const res = j && j.result && j.result.result;
      if (!res || !Array.isArray(res.data)) return { error: String((j && (j.resMsg || (j.result && j.result.resMsg))) || '返回格式不对').slice(0, 40), ...out };
      out.total = Number(res.total) || 0; out.pages = pageNo;
      for (const x of res.data) out.rows.push([x.createTime, x.passingResult]);
      if (out.rows.length >= out.total || !res.data.length) break;
    }
    return out;
  })()`;
}

/* 在一个已经连上的页面里查门禁（独立取数与「考勤 HR 读完顺路取」共用）。
 * send：CDP 发命令；listen(fn)：把网络事件转给 fn（截门户自己发的查询请求当模板）；closed()：连接或 Edge 是否已断。
 * 返回 { ok, days, ranges, needsLogin, error }；不负责关 Edge。 */
async function captureHicampusOnCdp({ send, listen, closed = () => false, url, ranges = [], deadline, pollMs = 1500, loginGraceMs = LOGIN_GRACE_MS, signal = null }) {
  const result = { ok: false, via: 'edge', days: null, ranges: [], needsLogin: false, error: '' };
  if (!url) { result.error = '没有公司域名，打不开园区门户'; return result; }
  if (!ranges.length) { result.ok = true; result.days = {}; return result; }
  let tpl = null;
  listen((m) => {
    if (tpl || m.method !== 'Network.requestWillBeSent') return;
    const r = m.params?.request || {};
    if (H.SWIPE_API.test(String(r.url || '')) && String(r.method).toUpperCase() === 'POST') tpl = { url: r.url, headers: r.headers || {} };
  });
  try {
    await send('Network.enable');
    await send('Page.enable');
    await send('Page.navigate', { url });
    let loginSince = 0, errorSince = 0;
    while (!tpl && Date.now() < deadline) {
      await delay(pollMs);
      if (signal?.aborted) { result.error = '已取消'; break; }
      if (closed()) { result.error = '和无头 Edge 的连接断了'; break; }
      const st = (await send('Runtime.evaluate', { expression: PAGE_STATE, returnByValue: true }))?.result?.result?.value || {};
      if (st.errorPage) { errorSince = errorSince || Date.now(); if (Date.now() - errorSince > 8000) { result.error = '园区门户没有打开（网络错误页）'; break; } continue; }
      errorSince = 0;
      if (st.hasPassword || st.hasQr) {
        loginSince = loginSince || Date.now();
        if (Date.now() - loginSince >= loginGraceMs) { result.needsLogin = true; result.error = `需要登录（停在 ${st.host || '登录页'}）`; break; }
        continue;
      }
      loginSince = 0;
    }
    if (!tpl && !result.error) result.error = '园区门户没有发出通行记录查询';
    if (tpl) {
      const rows = [];
      for (const rg of ranges) {
        if (Date.now() > deadline || signal?.aborted) { result.ranges.push({ ...rg, ok: false, error: '超时' }); continue; }
        const v = (await send('Runtime.evaluate', { expression: queryScript(tpl, rg.from, rg.to), awaitPromise: true, returnByValue: true }, 45000))?.result?.result?.value;
        const ok = !!v && !v.error && v.total != null;
        result.ranges.push({ ...rg, ok, total: v?.total ?? null, n: v?.rows?.length || 0, ...(ok ? {} : { error: v?.error || '没有结果' }) });
        if (ok) for (const [t, p] of v.rows) rows.push({ createTime: t, passingResult: p });
      }
      result.days = H.dayMapOf(rows);
      result.ok = result.ranges.some((r) => r.ok);
      if (!result.ok) result.error = result.ranges.map((r) => r.error).filter(Boolean)[0] || '查询失败';
    }
  } catch (e) { result.error = e.message; } finally { listen(null); }
  return result;
}

/* 独立取数（打开考勤页时 HR 已是新的、只差门禁）：自己起一个无头 Edge，查完就关。
 * 返回 { ok, days:{日期:{first,last,n}}, ranges:[{from,to,ok,total,n}], needsLogin, error, via:'edge', unavailable }
 * ranges：要查的时段 [{ from:'YYYY-MM-DD', to:'YYYY-MM-DD' }]（历史回填的月份 + 今天）。
 * launch / connect / fetchJson / find 只给测试或 w3 登录中心的临时页面（route.pageAsEdge）替换。 */
async function captureHicampus({ url, ranges = [], timeoutMs = 90000, loginGraceMs = LOGIN_GRACE_MS, pollMs = 1500, logger = console, env = process.env, signal = null,
  launch = launchHeadlessEdge, connect = connectCdp, fetchJson = getJson, find = findEdge, edgeWaitMs } = {}) {
  const result = { ok: false, via: 'edge', days: null, ranges: [], needsLogin: false, error: '', unavailable: false };
  if (!url) { result.error = '没有公司域名，打不开园区门户'; return result; }
  if (!ranges.length) { result.ok = true; result.days = {}; return result; }
  if (!find(env)) { result.error = '本机没有找到 Edge'; result.unavailable = true; return result; }
  let edge = null, cdp = null;
  try {
    edge = await launch({ purpose: '园区门禁取数', tag: 'hub-attendance-hc', env, logger, signal, waitMs: edgeWaitMs, maxLifeMs: timeoutMs + 60000,
      prepare: tmp => { try { require('./company-attendance-edge').copyProfile(tmp, env); } catch { /* 空白资料靠单点登录 */ } } });
    const deadline = Date.now() + timeoutMs;
    let page = null;
    for (let i = 0; i < 20 && !page; i += 1) {
      try { page = (await fetchJson(`http://127.0.0.1:${edge.port}/json/list`)).find((t) => t.type === 'page'); } catch { /* 还没起来 */ }
      if (!page) await delay(300);
    }
    if (!page) throw new Error('无头 Edge 没有启动');
    let fn = null;
    cdp = await connect(page.webSocketDebuggerUrl, { onEvent: (m) => fn?.(m) });
    Object.assign(result, await captureHicampusOnCdp({ send: cdp.send, listen: (f) => { fn = f; }, closed: () => cdp.closed || edge.closed, url, ranges, deadline, pollMs, loginGraceMs, signal }));
  } catch (e) {
    if (e.code === 'EDGE_YIELDED') result.yielded = true;
    result.error = e.message;
    result.unavailable = true;
  } finally {
    cdp?.close();
    if (edge) await edge.close();
  }
  if ((edge?.yielded || result.yielded) && !result.ok && !signal?.aborted) return captureHicampus({ ...arguments[0], edgeWaitMs: undefined });
  return result;
}

module.exports = { captureHicampus, captureHicampusOnCdp, queryScript, LOGIN_GRACE_MS };
