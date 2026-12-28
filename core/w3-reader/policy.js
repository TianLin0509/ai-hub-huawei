'use strict';
// w3 只读取数（2026-12-08）给 Agent 会话的边界：只许读公司内网网页、只回标题和正文文本。
// 依据：会话里的 Agent 常要查 w3 / 3ms / 心声 / 内部流程页面，以前只能让用户自己复制粘贴；
// 登录中心的原则（main/w3-login-center.js 开头）是不向 Agent 暴露执行脚本或取令牌的能力——
// 这里只开放「Hub 用固定脚本读出正文」这一件事：地址由 Agent 给，脚本、Cookie、令牌都不经它的手。
// 2026-12-09 异构审查返工（S1–S3）：
//   - 请求地址与最终落脚页都要 https、443、无账号密码、按域名落在公司站点；
//   - 带票据、授权码、令牌参数（?code= / #access_token= / ;jsessionid= 等）或落在登录站的一律不回正文；
//   - 操作与鉴权判定按路径「段」做（整段等于动作词，或驼峰动词如 doLogout / approveTask / getToken），
//     普通文档 slug（oauth-guide、how-to-delete-branch、jwt-token-design）不误杀；原文与每轮解码结果都要过（防 %ZZ 混编、双重编码绕过）。
const net = require('node:net');

const TEXT_DEFAULT = 12000;
const TEXT_MAX = 30000;
const SEARCH_SCOPES = Object.freeze(['all', '3ms', 'w3', 'wiki', 'term']);
const SEARCH_QUERY_MAX = 200;
const SEARCH_LIMIT_DEFAULT = 8;
const SEARCH_LIMIT_MAX = 20;
const SECRET_IN_TEXT_RE = /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{12,}|(?:access_token|id_token|refresh_token|auth_code|jsessionid|session_id|cookie|authorization|x-auth-token|private-token)\s*[:=]\s*[^\s,;'"`]{8,})/gi;

const LOGIN_HOST_RE = /^(?:login|sso|uniportal)\./i;
// 带凭据的参数键：出现在 query、hash 或路径矩阵参数（;jsessionid=）里都算。
const SENSITIVE_RE = /(?:^|[?&#;])(?:code|auth_code|token|access_token|id_token|refresh_token|ticket|samlresponse|samlart|session_id|jsessionid)=/i;

const ACTION_SEG = /^(?:log[-_]?(?:out|off)|sign[-_]?(?:out|off)|approve|reject|delete|remove|cancel|confirm|submit|withdraw|revoke|agree|disagree)$/i;
const AUTH_SEG = /^(?:oauth2?|token|authori[sz]e|sso|saml|cas)$/i;
// 驼峰动词：小写前缀 + 大写开头的动作词（doLogout、userLogout、getToken），或动作词开头 + 大写续词（approveTask、oauthCallback）。
const ACTION_CAMEL = /^(?:[a-z][a-z0-9]*(?:Log[Oo](?:ut|ff)|Sign[Oo](?:ut|ff)|Approve|Reject|Delete|Remove|Cancel|Confirm|Submit|Withdraw|Revoke|Agree|Disagree)(?:[A-Z][A-Za-z0-9]*)?|(?:logout|logoff|signout|signoff|approve|reject|delete|remove|cancel|confirm|submit|withdraw|revoke|agree|disagree)[A-Z][A-Za-z0-9]*)$/;
const AUTH_CAMEL = /^(?:[a-z][a-z0-9]*(?:Token|Authori[sz]e|O[Aa]uth2?|Sso|SSO|Saml|SAML|Cas|CAS)(?:[A-Z][A-Za-z0-9]*)?|(?:oauth2?|token|authori[sz]e|sso|saml|cas)[A-Z][A-Za-z0-9]*)$/;

// 合法的连续 %XX 段按 UTF-8 解码；非法的（%ZZ、残缺多字节）保留原样，不影响其余部分。
function decodeOnce(s) {
  return String(s).replace(/(?:%[0-9A-Fa-f]{2})+/g, run => { try { return decodeURIComponent(run); } catch { return run; } });
}
// 原文 + 最多 3 轮解码（到稳定为止），任一形态命中规则即拒。
function variants(s) {
  const out = [String(s || '')];
  for (let i = 0; i < 3; i += 1) { const next = decodeOnce(out[out.length - 1]); if (next === out[out.length - 1]) break; out.push(next); }
  return out;
}

const stripExt = seg => seg.replace(/\.(?:do|action|jsp|jspx|php|aspx?|html?|json)$/i, '');
function segments(pathname) { return String(pathname).split(/[\/;]/).map(s => stripExt(s.trim())).filter(Boolean); }
// 路径矩阵参数（a;b=c）里等号前的名字不算段，只看段本体。
const segBody = seg => seg.split('=')[0];

function pathHits(pathname, segRe, camelRe) {
  return variants(pathname).some(v => segments(v).some(seg => { const b = segBody(seg); return segRe.test(b) || camelRe.test(b); }));
}
function queryHitsAction(search) {
  return variants(search).some(v => v.replace(/^\?/, '').split(/[&;]/).some(pair => {
    const [k, val = ''] = pair.split('=');
    return [k, val].some(x => { const t = stripExt(String(x || '').trim()); return !!t && (ACTION_SEG.test(t) || ACTION_CAMEL.test(t)); });
  }));
}
const hasSensitiveParam = (...parts) => parts.some(p => variants(p).some(v => SENSITIVE_RE.test(v)));

function isActionUrl(u) { return pathHits(u.pathname, ACTION_SEG, ACTION_CAMEL) || queryHitsAction(u.search); }
function isAuthUrl(u) { return LOGIN_HOST_RE.test(u.hostname) || pathHits(u.pathname, AUTH_SEG, AUTH_CAMEL) || hasSensitiveParam(u.pathname, u.search, u.hash); }

const lowerHost = host => String(host || '').toLowerCase().replace(/\.$/, '');
const inDomain = (host, site) => !!site && !!host && (host === site || host.endsWith('.' + site));

// 公司站点的「地址形态」：https、443、无账号密码、不是 IP 或本机、域名落在公司下。insecureTest 只给本机假门户测试用（放开 http 与端口）。
function companyOrigin(url, site, { insecureTest = false } = {}) {
  if (!insecureTest && url.protocol !== 'https:') return { ok: false, reason: 'bad-scheme', message: '只支持 https:// 开头的公司网页地址' };
  if (insecureTest && !['https:', 'http:'].includes(url.protocol)) return { ok: false, reason: 'bad-scheme', message: '只支持网页地址' };
  if (url.username || url.password) return { ok: false, reason: 'credentials', message: '地址里不能带账号或密码' };
  const host = lowerHost(url.hostname);
  if (!host || net.isIP(host.replace(/^\[|\]$/g, '')) || (!insecureTest && host === 'localhost')) return { ok: false, reason: 'not-company', message: '只读公司内网站点（按域名访问），不读 IP 或本机地址' };
  if (!inDomain(host, site)) return { ok: false, reason: 'not-company', message: `只读公司内网站点（*.${site}）；公网网页请用会话自带的联网工具` };
  if (!insecureTest && url.port && url.port !== '443') return { ok: false, reason: 'port', message: '只读常规端口（443）上的公司站点' };
  return { ok: true, host };
}

// 只有下列两个已知的只读详情页用片段承载文档编号。对外只保留这些固定字段。
// 普通锚点不回传，无法识别的应用路由不能直接当父页面读取。
function articleRoute(url, site) {
  const hash = url.hash;
  if (!/^#!?\//.test(hash) || /^#!?\/$/.test(hash)) return '';
  const key = /^[A-Za-z0-9_-]{1,128}$/;
  const host = lowerHost(url.hostname);
  if (host === 'xinsheng.' + site && url.pathname === '/next/detail/') {
    const id = /^#\/index\?uuid=([\w-]+)(?:&uniqueType=homeRanking)?$/.exec(hash)?.[1];
    if (id && key.test(id)) return hash;
  }
  if (host === '3ms.' + site && url.pathname === '/terminology/'
    && /^#\/main\/termDetail\?id=[a-zA-Z0-9_-]{1,128}$/.test(hash)) return hash;
  return null;
}

function checkedPage(url, site, origin) {
  const route = articleRoute(url, site);
  if (route === null) return { ok: false, reason: 'unsupported-route', message: '无法确认这个站内链接指向哪篇正文。请按标题搜索，或使用网页的分享链接' };
  url.hash = route;
  return { ok: true, url: url.toString(), host: origin.host };
}

// Agent 给的地址：形态合格、不是登录站、不带票据参数、不是鉴权回调或操作链接。
function checkUrl(raw, domain) {
  const site = lowerHost(domain);
  if (!site || !site.includes('.')) return { ok: false, reason: 'no-domain', message: '还不知道公司域名：先在 HUB-H 里打开一次门户待办或帖子页，Hub 会自动记下' };
  let url;
  try { url = new URL(String(raw || '').trim()); } catch { return { ok: false, reason: 'bad-url', message: '地址格式不对：请给完整的 https:// 开头的网页地址' }; }
  const origin = companyOrigin(url, site);
  if (!origin.ok) return origin;
  if (isAuthUrl(url)) return { ok: false, reason: 'auth-path', message: '这是登录站、鉴权回调或带票据 / 令牌参数的地址，按规则不读' };
  if (isActionUrl(url)) return { ok: false, reason: 'action-link', message: '这个地址看起来是登出、审批、删除、提交一类的操作链接；本工具只读查看类页面' };
  return checkedPage(url, site, origin);
}

// 读完后核对最终落脚页仍是公司站点（形态规则同请求地址）。
function onCompanyHost(raw, domain, opts = {}) {
  try { return companyOrigin(new URL(String(raw || '')), lowerHost(domain), opts).ok; } catch { return false; }
}

// 最终落脚页是登录站、鉴权回调，或地址里带票据 / 令牌参数：只当「要登录」处理，不回正文和地址。
function onAuthPage(raw) {
  try { return isAuthUrl(new URL(String(raw || ''))); } catch { return true; }
}

// 去掉 #hash 后的地址（返回给 Agent 的地址一律不带片段）。
function withoutHash(raw) { try { const u = new URL(String(raw || '')); u.hash = ''; return u.toString(); } catch { return ''; } }

// 页面里的同公司正文链接：去重、只留合格的公司地址（不含操作、鉴权、带票据的链接），最多 n 条。
function companyLinks(links, domain, n = 30) {
  const out = [], seen = new Set();
  for (const l of Array.isArray(links) ? links : []) {
    const raw = String(l?.href || '');
    if (onAuthPage(raw)) continue;
    const checked = checkUrl(raw, domain);
    if (!checked.ok || seen.has(checked.url)) continue;
    const text = String(l?.text || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!text) continue;
    seen.add(checked.url);
    out.push({ text, href: checked.url });
    if (out.length >= n) break;
  }
  return out;
}

// 员工助手回的渲染后 HTML → 分行正文（块级标签换行、去脚本样式、解实体）。
function htmlToText(html) {
  return String(html || '')
    .replace(/<(head|title|script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|table|ul|ol|dd|dt)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&amp;/g, '&');
}

// 接口地址（JSON）员工助手读不出来（probe 33：EXTRACT_FAILED），直接走登录中心，省一次失败和熔断计数。
function looksLikeApi(url) {
  try {
    const u = new URL(url);
    return /\/(?:rest|service|api|openapi|ajax)\//i.test(u.pathname) || /\.json$/i.test(u.pathname);
  } catch { return false; }
}

function clampChars(n) {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 ? Math.min(TEXT_MAX, Math.max(500, v)) : TEXT_DEFAULT;
}

// 正文整理：压空白、去连续空行，按 offset / max_chars 分页（没读完给 nextOffset）。
function tidyText(text, maxChars, offset = 0) {
  const clean = String(text || '').replace(/\r/g, '').replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const max = clampChars(maxChars);
  const from = Math.min(clean.length, Math.max(0, Math.round(Number(offset)) || 0));
  const end = Math.min(clean.length, from + max);
  return { text: clean.slice(from, end), totalChars: clean.length, offset: from, truncated: end < clean.length, ...(end < clean.length ? { nextOffset: end } : {}) };
}

// 员工助手偶尔回的是登录页本身（单点刚过期）：按登录页特征识别，交给登录中心那条路。
function looksLikeLoginText(text, finalUrl = '') {
  const head = String(text || '').slice(0, 2000);
  let host = '';
  try { host = new URL(finalUrl).hostname; } catch { host = ''; }
  if (LOGIN_HOST_RE.test(host)) return true;
  return /(扫码登录|账号登录|帐号登录|忘记密码)/.test(head) && head.length < 1500;
}

// ---- w3_search 参数校验、结果 URL 清洗与脱敏 ----
function checkSearchQuery(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'bad-query', message: '检索词 query 必须是 1–200 字的非空字符串' };
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return { ok: false, reason: 'bad-query', message: '检索词 query 不能为空' };
  if (cleaned.length > SEARCH_QUERY_MAX) return { ok: false, reason: 'bad-query', message: `检索词 query 最多 ${SEARCH_QUERY_MAX} 字` };
  return { ok: true, query: cleaned };
}

function checkSearchScope(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, scope: 'all' };
  if (typeof raw !== 'string') return { ok: false, reason: 'bad-scope', message: `检索范围 scope 必须是 ${SEARCH_SCOPES.join(' / ')} 之一` };
  const scope = raw.trim().toLowerCase();
  if (!SEARCH_SCOPES.includes(scope)) return { ok: false, reason: 'bad-scope', message: `检索范围 scope 不支持「${raw.slice(0, 32)}」，可选：${SEARCH_SCOPES.join(' / ')}` };
  return { ok: true, scope };
}

function clampSearchLimit(raw) {
  if (raw === undefined || raw === null || raw === '') return SEARCH_LIMIT_DEFAULT;
  const v = Math.round(Number(raw));
  if (!Number.isFinite(v)) return SEARCH_LIMIT_DEFAULT;
  return Math.min(SEARCH_LIMIT_MAX, Math.max(1, v));
}

function checkSearchParams({ query, scope, limit } = {}) {
  const q = checkSearchQuery(query);
  if (!q.ok) return q;
  const s = checkSearchScope(scope);
  if (!s.ok) return s;
  if (limit !== undefined && limit !== null && limit !== '') {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > SEARCH_LIMIT_MAX) {
      return { ok: false, reason: 'bad-limit', message: `返回条数 limit 必须是 1–${SEARCH_LIMIT_MAX} 的整数` };
    }
  }
  return { ok: true, query: q.query, scope: s.scope, limit: clampSearchLimit(limit) };
}

// 清洗搜索结果地址：内网检索接口常返回同公司 http:// 链接，仅对公司域名默认 80 端口安全升级为 https://，
// 再一律经 checkUrl 过滤掉非公司外链、登录站、鉴权路径、带票据 / 令牌参数及操作链接。
function cleanSearchUrl(raw, domain, { insecureTest = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'empty' };
  const site = lowerHost(domain);
  if (!site || !site.includes('.')) return { ok: false, reason: 'no-domain' };
  let parsed;
  try { parsed = new URL(text); } catch { return { ok: false, reason: 'bad-url' }; }
  if (!insecureTest && parsed.protocol === 'http:') {
    const host = lowerHost(parsed.hostname);
    const defaultPort = !parsed.port || parsed.port === '80';
    if (!parsed.username && !parsed.password && defaultPort && host && !net.isIP(host.replace(/^\[|\]$/g, '')) && inDomain(host, site)) {
      parsed.protocol = 'https:';
      parsed.port = '';
    }
  }
  if (insecureTest) {
    const origin = companyOrigin(parsed, site, { insecureTest: true });
    if (!origin.ok) return origin;
    if (isAuthUrl(parsed)) return { ok: false, reason: 'auth-path' };
    if (isActionUrl(parsed)) return { ok: false, reason: 'action-link' };
    return checkedPage(parsed, site, origin);
  }
  return checkUrl(parsed.toString(), site);
}

// 清洗搜索标题 / 摘要：去 HTML 高亮标签、解实体、遮蔽任何类似令牌 / Cookie 的片段。
function redactSearchText(text, maxLen = 280) {
  const plain = htmlToText(String(text || ''))
    .replace(SECRET_IN_TEXT_RE, '[已脱敏]')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > maxLen ? plain.slice(0, maxLen - 1) + '…' : plain;
}

function formatSearchDate(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw === 'number' || /^\d{10,13}$/.test(String(raw).trim())) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return '';
    const ms = num > 1e11 ? num : num * 1000;
    const d = new Date(ms);
    if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 || d.getUTCFullYear() > 2100) return '';
    return d.toISOString().slice(0, 10);
  }
  const m = /(\d{4}-\d{2}-\d{2})/.exec(String(raw));
  return m ? m[1] : String(raw).replace(/\s+/g, ' ').trim().slice(0, 20);
}

function normalizeSearchSource(raw, url = '') {
  const s = String(raw || '').toLowerCase();
  if (s === 'term' || /term|glossar|terminolog/.test(s)) return 'term';
  if (s === 'wiki' || /wiki/.test(s)) return 'wiki';
  if (s === '3ms' || /3ms|hw3ms/.test(s)) return '3ms';
  if (s === 'w3') return 'w3';
  try {
    const h = lowerHost(new URL(url).hostname);
    if (h.startsWith('wiki.')) return 'wiki';
    if (h.startsWith('3ms.')) return '3ms';
  } catch { /* 保持默认 */ }
  return 'w3';
}

// 对原始候选列表做全量安全清洗与去重：凡带不合规 URL（外链、登录站、敏感参数、操作链）的一律整条丢弃；
// 仅术语定义本身未附链接时允许 url 为空字符串。
function sanitizeSearchItems(rawItems, domain, limit = SEARCH_LIMIT_DEFAULT, { insecureTest = false } = {}) {
  const max = clampSearchLimit(limit);
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(rawItems) ? rawItems : []) {
    if (!item || typeof item !== 'object') continue;
    const rawUrl = String(item.url || '').trim();
    let url = '';
    if (rawUrl) {
      const checked = cleanSearchUrl(rawUrl, domain, { insecureTest });
      if (!checked.ok) continue;
      url = checked.url;
    }
    const source = normalizeSearchSource(item.source, url);
    if (!url && source !== 'term') continue;
    const title = redactSearchText(item.title, 160);
    const snippet = redactSearchText(item.snippet, 320);
    if (!title && !snippet) continue;
    const dedupeKey = source === 'term' ? `t:term:${title.toLowerCase()}` : (url ? `u:${url}` : `t:${source}:${title.toLowerCase()}`);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ title: title || '（无标题）', url, snippet, source, date: formatSearchDate(item.date) });
    if (out.length >= max) break;
  }
  return out;
}

module.exports = { checkUrl, onCompanyHost, onAuthPage, withoutHash, companyLinks, htmlToText, looksLikeApi, clampChars, tidyText, looksLikeLoginText,
  decodeOnce, variants, TEXT_DEFAULT, TEXT_MAX,
  SEARCH_SCOPES, SEARCH_QUERY_MAX, SEARCH_LIMIT_DEFAULT, SEARCH_LIMIT_MAX,
  checkSearchQuery, checkSearchScope, clampSearchLimit, checkSearchParams, cleanSearchUrl, redactSearchText, formatSearchDate, normalizeSearchSource, sanitizeSearchItems };
