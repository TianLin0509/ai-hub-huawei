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
  url.hash = '';
  return { ok: true, url: url.toString(), host: origin.host };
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
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ')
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

module.exports = { checkUrl, onCompanyHost, onAuthPage, withoutHash, companyLinks, htmlToText, looksLikeApi, clampChars, tidyText, looksLikeLoginText,
  decodeOnce, variants, TEXT_DEFAULT, TEXT_MAX };
