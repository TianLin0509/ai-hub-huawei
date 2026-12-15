'use strict';
// 反馈收件机的地址从哪来（r42，2026-11-18）：开箱即用，不让同事填。
// 维护人把收件地址发在公司内源（openx 项目，见 app-update/openx-config.js）一个固定名称的小发布里：
//   版本名 feedback-receiver，附件 feedback-receiver.json，内容 {"urls":["http://<计算机名全称>:18767"]}
// 这里读出来缓存到数据目录；读不到（内源连不上、还没发布）就用上次缓存。地址不写进代码和提交。
// 顺带回答「内源连不连得上」：公开版据此判断用户在不在公司内（在公司内就走内网，不发阿里云）。
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('./atomic-write');
const { acceptableIPv4 } = require('./intranet-address');

const RELEASE = 'feedback-receiver';
const FILE = 'feedback-receiver.json';
// 2026-11-19 黑洞复盘：版本列表约 45 KB，收件机本机实测 1.3–1.6 秒，离得远的同事很容易超过原来的 3 秒（正文也算在内），
// 超时就当「内源连不上」、没有地址只能排队。取地址在后台做、不挡界面，所以列表放宽到 10 秒，详情与附件 5 秒。
const TIMEOUT_MS = 5000;
const LIST_TIMEOUT_MS = 10000;
const MEMO_MS = 10 * 60 * 1000;
const MAX_URLS = 4;
// 版本列表按发布时间倒序分页；每版 Hub 都会新增 2 个以上版本，收件地址那一版迟早掉出第一页。最多翻 5 页（500 个版本）。
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
// 2026-11-29（第一阶段真机联调）：绿区匿名读内源全部回 401，收件配置永远刷新不了。这时借本人内源登录读一次（readViaLogin，主进程注入）：
// 只在内源连得上、但匿名被要求登录时才用；本地缓存 12 小时内刷新过就不借；借过一次（不论成败）1 小时内不再借——不频繁开 Edge。
// 借登录在后台进行、不等它：这一轮照旧用缓存，读到后更新缓存与记忆，下一轮就用上新配置（不拖慢心跳与社区页；黄区匿名能读，根本不触发）。
const LOGIN_FRESH_MS = 12 * 60 * 60 * 1000;
const LOGIN_COOLDOWN_MS = 60 * 60 * 1000;
const LOGIN_NO_TOKEN_MAX_MS = 24 * 60 * 60 * 1000;
const AUTH_REASON_RE = /要求登录|未登录|登陆|HTTP 40[13]|\b40[13]\b/;

function openxConfig() { try { return require('./app-update/openx-config'); } catch { return null; } }

function cacheFile(dataDir) { return path.join(dataDir, 'hub-feedback-receiver.json'); }

// 只接受 http(s)://主机[:端口]，不带账号、路径、查询；主机只能是私网 IPv4（含回环）或与内源站点同一主域的公司内网域名
// （计算机名写全称）。公网 IP、其他域名、单段计算机名一律不认：
// 发布误填或缓存被改时，诊断包也不会被送到公司外（r42 返工）。
function allowedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  // IP 与收件机建议发布的地址用同一套内网判断（core/intranet-address.js）：私网或企业自用 /8（如 7.x）。
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return acceptableIPv4(h);
  const suffix = companyDomain();
  return !!suffix && h.endsWith('.' + suffix) && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9.-]+$/.test(h);
}
// 公司主域取自内源站点地址的最后两段（openx-config.fileSite），代码里不写死。
function companyDomain() {
  try { return new URL(openxConfig().fileSite).hostname.toLowerCase().split('.').slice(-2).join('.'); } catch { return ''; }
}
function cleanUrl(value) {
  let u; try { u = new URL(String(value || '').trim()); } catch { return ''; }
  if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash || !['', '/'].includes(u.pathname)) return '';
  if (!allowedHost(u.hostname)) return '';
  return u.origin;
}
function cleanUrls(list) { return [...new Set((Array.isArray(list) ? list : []).map(cleanUrl).filter(Boolean))].slice(0, MAX_URLS); }
function cleanBoardReleaseId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 && n <= 1e9 ? n : 0;
}
// 绿区心跳上行用的群机器人地址（第二阶段）：严格白名单，见 community/pulse-envelope.js；没配置就是 []，上行整段不动。
function cleanPulseWebhooks(list) { try { return require('./community/pulse-envelope').cleanPulseWebhooks(list); } catch { return []; } }
// 绿区心跳上行用的云文档表格配置（2026-12-01）：严格白名单主机与标识，见 community/pulse-envelope.js；没配置就是 null。
function cleanPulseCloudDoc(raw) { try { return require('./community/pulse-envelope').cleanPulseCloudDoc(raw); } catch { return null; } }
// 收件配置 feedback-receiver.json 的内容 → 清洗后的结果；没有可用收件地址返回 null。
function parseReceiverJson(parsed, defaultBoardId = 0) {
  const urls = cleanUrls(parsed && parsed.urls);
  if (!urls.length) return null;
  const pulseCloudDoc = cleanPulseCloudDoc(parsed && parsed.pulseCloudDoc);
  return {
    urls,
    boardReleaseId: cleanBoardReleaseId(parsed && parsed.boardReleaseId) || defaultBoardId,
    pulseWebhooks: cleanPulseWebhooks(parsed && parsed.pulseWebhooks),
    ...(pulseCloudDoc ? { pulseCloudDoc } : {}),
  };
}

function readCache(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile(dataDir), 'utf8'));
    const pulseCloudDoc = cleanPulseCloudDoc(raw.pulseCloudDoc);
    return {
      urls: cleanUrls(raw.urls),
      boardReleaseId: cleanBoardReleaseId(raw.boardReleaseId),
      pulseWebhooks: cleanPulseWebhooks(raw.pulseWebhooks),
      ...(pulseCloudDoc ? { pulseCloudDoc } : {}),
      at: Number(raw.at) || 0,
    };
  } catch { return { urls: [], boardReleaseId: 0, pulseWebhooks: [], at: 0 }; }
}
function writeCache(dataDir, urls, at, boardReleaseId = 0, pulseWebhooks = [], pulseCloudDoc = null) {
  try {
    writeFileAtomic(fs, cacheFile(dataDir), JSON.stringify({
      urls,
      ...(boardReleaseId ? { boardReleaseId } : {}),
      ...(pulseWebhooks.length ? { pulseWebhooks } : {}),
      ...(pulseCloudDoc ? { pulseCloudDoc } : {}),
      at,
    }) + '\n');
  } catch { /* 存不下就下次再查 */ }
}

// 失败要说得出是哪一种：超时、被代理拦成网页、HTTP 错误、网络错误（带错误码），设置页和反馈窗口直接显示。
async function getJson(fetchImpl, url, timeoutMs, maxBytes = 64 * 1024) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let res;
    try { res = await fetchImpl(url, { signal: ac.signal, cache: 'no-store', redirect: 'error' }); }
    catch (e) {
      if (ac.signal.aborted) throw new Error(`${timeoutMs / 1000} 秒内没有响应`);
      const code = e && e.cause && (e.cause.code || e.cause.message);
      throw new Error(`网络错误 ${code || (e && e.message) || ''}`.trim());
    }
    // 2026-11-29（审查 Codex F10 + R55 回归）：
    // - HTTP 401（除代理风险提示页外，不论 JSON/HTML/空正文）与 HTTP 403（非 HTML 正文）都标成结构化的「要求登录」（openxReachable=true）；
    // - HTTP 403 返回 HTML（如公司外/代理拦截页 HIS Proxy Notification）仍按 HTTP 403 处理（openxReachable=false），避免外网误判成「在内网要登录」。
    if (res && (res.status === 401 || res.status === 403)) {
      let t = '';
      try { t = await require('./community/read-limited').readLimitedText(res, 4096); } catch {}
      const isHtml = /^\s*</.test(t);
      const isProxyBlock = /Proxy\s+Notification|接受风险并访问/i.test(t);
      if ((res.status === 401 && !isProxyBlock) || (res.status === 403 && !isHtml)) {
        throw Object.assign(new Error(`内源要求登录（HTTP ${res.status}）`), { authRequired: true });
      }
      throw new Error(`HTTP ${res.status}`);
    }
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
    let text;
    try { text = await require('./community/read-limited').readLimitedText(res, maxBytes); }
    catch (e) {
      if (e && e.code === 'BODY_TOO_LARGE') throw new Error('内容过大');
      throw new Error(ac.signal.aborted ? `${timeoutMs / 1000} 秒内没收完内容` : `读内容出错 ${e && e.message}`);
    }
    if (/^\s*</.test(text)) throw new Error('收到的是网页而不是数据（可能被公司代理拦截）');
    return JSON.parse(text.trim());
  } finally { clearTimeout(timer); }
}

function safeFileUrl(u, site) {
  try {
    const url = new URL(String(u || '')); const host = new URL(site).hostname.toLowerCase();
    return url.protocol === 'https:' && (url.hostname === host || url.hostname.endsWith('.' + host)) ? url.href : '';
  } catch { return ''; }
}

// 返回 { urls, boardReleaseId, pulseWebhooks, from: 'openx' | 'cache' | 'none', openxReachable, reason }（借登录读到的另带 via: 'login'）。
// readViaLogin（可选，主进程注入 main/openx-login-board.js createOpenxReceiverReader）：() => { ok, json } —— 借内源登录读回的
// feedback-receiver.json（解析后的对象），这里照样清洗；它自己另有冷却与并发互斥。
function createReceiverAddress({ dataDir, fetchImpl, config = openxConfig(), now = Date.now, timeoutMs = TIMEOUT_MS, listTimeoutMs = LIST_TIMEOUT_MS,
  readViaLogin = null, loginFreshMs = LOGIN_FRESH_MS, loginCooldownMs = LOGIN_COOLDOWN_MS } = {}) {
  let memo = null, pending = null, loginPending = null, loginNextAt = 0, noTokenStreak = 0;

  async function lookup() {
    const cache = readCache(dataDir);
    const defaultBoardId = cleanBoardReleaseId(config && config.boardReleaseId);
    const fallback = (openxReachable, reason, authRequired = false) => ({
      urls: cache.urls,
      boardReleaseId: cache.boardReleaseId || defaultBoardId,
      pulseWebhooks: cache.pulseWebhooks,
      ...(cache.pulseCloudDoc ? { pulseCloudDoc: cache.pulseCloudDoc } : {}),
      from: cache.urls.length ? 'cache' : 'none',
      openxReachable,
      reason,
      ...(authRequired ? { authRequired: true } : {}),
    });
    if (!config || !config.api || !config.projectId || typeof fetchImpl !== 'function') return fallback(false, '没有内源配置');
    const norm = v => String(v || '').trim().toLowerCase();
    const isHit = r => r && r.id != null && (norm(r.version) === RELEASE || norm(r.version).startsWith(RELEASE + ' '));
    let hits = [];
    // 2026-11-29（任务书 A · L1）：先读内源 Pages 全量索引（匿名、和检查更新共用同一份缓存）：里面带着每版的附件，不用再调 by_id。
    // 读到了就以它为准；没开 Pages、读不到、格式不对就走下面的老路；不在公司网络（离线类错误）直接按连不上处理。
    const ox = require('./app-update/openx-source');
    let pagesDetails = null;
    const pagesUrl = ox.pagesUrlFor(config.projectId, process.env, config);
    if (pagesUrl) {
      try {
        const pg = await ox.loadPages({ fetchImpl, url: pagesUrl, projectId: config.projectId, timeoutMs });
        hits = pg.records.filter(isHit);
        pagesDetails = pg.details;
      } catch (e) {
        if (ox.isOfflineError(e)) return fallback(false, `内源连不上：${e && e.message ? e.message : e}`);
      }
    }
    // R55（索引优先）：配了版本索引就先读索引（by_id 匿名可读、一次全量）；索引读不到或里面没有收件地址版本，再翻列表。
    const envIndex = require('./app-update/openx-source').indexOverrideFromEnv();   // 写 0 = 显式关掉索引
    const indexId = envIndex ?? (Number(config.indexReleaseId) || 0);
    let indexError = '';
    if (indexId && !pagesDetails) {
      try { hits = (await require('./app-update/openx-source').loadIndex({ fetchImpl, api: config.api, timeoutMs: Math.max(timeoutMs, listTimeoutMs), indexId })).filter(isHit); }
      catch (e) {
        // 审查 P1-3 ②：离线或超时就按连不上处理，不再向同一个站点翻列表（免得等两遍）。
        const ox = require('./app-update/openx-source');
        if (!ox.isAuthError(e) && (ox.isOfflineError(e) || /超时|timeout|abort/i.test(String(e && e.message)) || (e && e.name === 'AbortError'))) {
          return fallback(false, `内源连不上：${e && e.message ? e.message : e}`);
        }
        indexError = e && e.message ? e.message : String(e);
      }
    }
    // 索引读到了就以它为准（全量，发版流水线每次发布后更新），里面没有收件地址版本也不再翻列表。
    for (let page = 1; page <= MAX_PAGES && !pagesDetails && !hits.length && !(indexId && !indexError); page++) {
      let records;
      try {
        const list = await getJson(fetchImpl, `${config.api}by_project_id?projectId=${config.projectId}&currentPage=${page}&pageSize=${PAGE_SIZE}`,
          Math.max(timeoutMs, listTimeoutMs), 512 * 1024);
        // R55（2026-11-27）：列表接口要求登录（code 401/403）——如实说要求登录（附上索引为什么没读到）；索引读到了只是没有收件地址版本就不再翻页。
        if (list && /^(401|403)$/.test(String(list.code)) && page === 1) {
          if (!indexId) throw Object.assign(new Error(`内源要求登录（接口返回 ${list.code}），也没有配置版本索引`), { authRequired: true });
          if (indexError) throw Object.assign(new Error(`内源要求登录（接口返回 ${list.code}），版本索引也没读到：${indexError}`), { authRequired: true });
          break;   // 索引读到了但里面没有收件地址版本：按「还没有发布收件地址」处理
        }
        if (!list || String(list.code) !== '0' || !list.data || !Array.isArray(list.data.records)) throw new Error('版本列表格式不对');
        records = list.data.records;
      } catch (e) {
        // 第一页都取不到才算内源连不上；翻页中途出错按「没找到」处理。
        // 要求登录（R55）说明内源是连得上的（人在公司内），只是列表要登录。
        if (page === 1) return e && e.authRequired ? fallback(true, e.message, true) : fallback(false, `内源连不上：${e.message}`);
        break;
      }
      hits = records.filter(isHit);
      if (records.length < PAGE_SIZE) break;
    }
    hits = hits.sort((a, b) => (Date.parse(b.releaseTime || '') || 0) - (Date.parse(a.releaseTime || '') || 0)).slice(0, 3);
    for (const rec of hits) {
      try {
        // detailOf 里 by_id 回的版本名和收件地址版本对不上（索引 id 填错）时给空附件，等同原来的跳过（审查 P2-4）。
        const pkgs = pagesDetails ? (pagesDetails.get(String(rec.id)) || [])
          : await ox.detailOf({ id: rec.id, version: rec.version }, { fetchImpl, api: config.api, timeoutMs, projectId: config.projectId, login: false });
        const pkg = pkgs.find(p => p && String(p.originalFileName || '').toLowerCase() === FILE && safeFileUrl(p.url, config.fileSite));
        if (!pkg) continue;
        const got = parseReceiverJson(await getJson(fetchImpl, safeFileUrl(pkg.url, config.fileSite), timeoutMs), defaultBoardId);
        if (!got) continue;
        writeCache(dataDir, got.urls, now(), got.boardReleaseId, got.pulseWebhooks, got.pulseCloudDoc);
        return { ...got, from: 'openx', openxReachable: true, reason: '' };
      } catch (e) { return fallback(true, `读收件地址失败：${e.message}`, !!(e && (e.authRequired || require('./app-update/openx-source').isAuthError(e)))); }
    }
    return fallback(true, '内源上还没有发布收件地址');
  }

  // 匿名读被要求登录时，后台借一次登录（规则见文件头 LOGIN_* 的说明）。返回这次借登录的 promise（单测等它），不需要时返回 null。
  function maybeLoginRefresh(value) {
    if (typeof readViaLogin !== 'function' || loginPending || !value || value.from === 'openx' || !value.openxReachable) return null;
    if (!value.authRequired && !AUTH_REASON_RE.test(String(value.reason || ''))) return null;
    const t = now();
    if (t < loginNextAt) return null;
    const cache = readCache(dataDir);
    if (cache.urls.length && cache.at && t - cache.at < loginFreshMs) return null;
    loginNextAt = t + loginCooldownMs;
    const defaultBoardId = cleanBoardReleaseId(config && config.boardReleaseId);
    loginPending = Promise.resolve().then(() => readViaLogin({})).then(r => {
      const got = r && r.ok ? parseReceiverJson(r.json, defaultBoardId) : null;
      if (!got) {
        if (r && r.noToken) { noTokenStreak += 1; loginNextAt = t + Math.min(LOGIN_NO_TOKEN_MAX_MS, loginCooldownMs * 2 ** Math.min(10, noTokenStreak - 1)); }
        return { ok: false, reason: (r && r.error) || '借登录没读到收件配置' };
      }
      noTokenStreak = 0;
      writeCache(dataDir, got.urls, now(), got.boardReleaseId, got.pulseWebhooks, got.pulseCloudDoc);
      memo = { at: now(), value: { ...got, from: 'openx', via: 'login', openxReachable: true, reason: '' } };
      return { ok: true };
    }).catch(e => ({ ok: false, reason: e && e.message ? e.message : String(e) })).finally(() => { loginPending = null; });
    return loginPending;
  }

  // 10 分钟内复用结果；同一时刻只查一次。force 用于补发前重新取地址。
  // background（2026-12-15，公司要求后台不再读内源的版本索引与发布附件）：社区心跳等后台调用只用本机缓存，
  // 不连内源、不借登录；缓存里没有地址就先不发，等用户点一键反馈、入群等操作取到地址后再用。
  async function resolve({ force = false, background = false } = {}) {
    if (background && !force) {
      if (memo) return memo.value;
      const cache = readCache(dataDir);
      return { urls: cache.urls, boardReleaseId: cache.boardReleaseId || cleanBoardReleaseId(config && config.boardReleaseId), pulseWebhooks: cache.pulseWebhooks,
        ...(cache.pulseCloudDoc ? { pulseCloudDoc: cache.pulseCloudDoc } : {}), from: cache.urls.length ? 'cache' : 'none',
        openxReachable: cache.urls.length > 0, reason: cache.urls.length ? '' : '后台不读内源，等用户操作时再取收件地址' };
    }
    if (!force && memo && now() - memo.at < MEMO_MS) return memo.value;
    if (!pending) pending = lookup().then(value => { memo = { at: now(), value }; maybeLoginRefresh(value); return value; }).finally(() => { pending = null; });
    return pending;
  }

  return { resolve, readCache: () => readCache(dataDir), _loginPending: () => loginPending };
}

module.exports = { TIMEOUT_MS, LIST_TIMEOUT_MS, PAGE_SIZE, MAX_PAGES, LOGIN_FRESH_MS, LOGIN_COOLDOWN_MS, createReceiverAddress, cleanUrl, cleanUrls,
  cleanPulseWebhooks, cleanPulseCloudDoc, parseReceiverJson, allowedHost, companyDomain, readCache, cacheFile, RELEASE, FILE };
