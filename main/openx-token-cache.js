'use strict';
// 背景：内源 /openxApi/* 11-28 起匿名一律回 {"code":401}，只认 Authorization: Bearer <token>（只带 Cookie 也不行）。
// 现在借 Edge 登录拿到一次后只存在本进程内存里，到期前（或遇 401 作废）用 Node/Electron 的 fetch 直接带上它调接口，不再开 Edge。
const SKEW_MS = 5 * 60 * 1000;        // 到期前 5 分钟就当过期，免得用到一半失效（任务书 A2）
const NO_EXP_TTL_MS = 60 * 60 * 1000;  // 解析不出 exp 时最多用 1 小时
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

let cached = null;   // { token, until }
let isPaused = () => false;
// 记在这里的不再收，凭证会接着试全新空白配置。只在内存、最多记 8 枚。
const rejected = [];
const MAX_REJECTED = 8;

function jwtExpMs(token) {
  const parts = String(token || '').split('.');
  if (parts.length < 2) return 0;
  try {
    const body = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    const exp = Number(body && body.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
  } catch (_) { return 0; }
}

function remember(token, now = Date.now()) {
  if (isPaused()) return false;
  const t = String(token || '').trim();
  if (!t || t.length > 8192 || /\s/.test(t) || rejected.includes(t)) return false;
  const exp = jwtExpMs(t);
  const until = exp ? Math.min(exp - SKEW_MS, now + MAX_TTL_MS) : now + NO_EXP_TTL_MS;
  if (until <= now) return false;
  cached = { token: t, until };
  return true;
}
function get(now = Date.now()) {
  if (isPaused() || !cached) return '';
  if (now >= cached.until) { cached = null; return ''; }
  return cached.token;
}
function has(now = Date.now()) { return !!get(now); }
function clear() { cached = null; }
function setPauseCheck(check) { isPaused = check; if (isPaused()) clear(); }
function reject(token) {
  const t = String(token || '').trim();
  if (!t) return;
  if (!rejected.includes(t)) { rejected.push(t); if (rejected.length > MAX_REJECTED) rejected.shift(); }
  if (cached && cached.token === t) cached = null;
}
function isRejected(token) { return rejected.includes(String(token || '').trim()); }
function _resetRejected() { rejected.length = 0; }

const isUnauth = (status, body) => status === 401 || status === 403 || !!(body && /^(401|403)$/.test(String(body.code)));

// 其他失败返回 { ok:false, reason }。不跟随跳转；超时含正文。
async function getJsonWithToken(fetchImpl, url, { signal = null, timeoutMs = 8000, now = Date.now } = {}) {
  const token = get(now());
  if (!token) return { ok: false, noToken: true };
  if (typeof fetchImpl !== 'function') return { ok: false, reason: '没有网络' };
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => ac.abort(), Math.max(1, timeoutMs));
  try {
    const res = await fetchImpl(url, { headers: { Authorization: 'Bearer ' + token }, signal: ac.signal, cache: 'no-store', redirect: 'error' });
    let body = null;
    try { body = JSON.parse(String(await res.text()).trim()); } catch (_) {}
    if (isUnauth(res && res.status, body)) { reject(token); return { ok: false, unauth: true }; }
    if (!res || !res.ok) return { ok: false, reason: `HTTP ${res && res.status}` };
    if (!body || String(body.code) !== '0' || !body.data) return { ok: false, reason: '返回内容不对' };
    return { ok: true, data: body.data };
  } catch (error) {
    return { ok: false, reason: ac.signal.aborted ? '超时没响应' : String((error && error.message) || error).slice(0, 80) };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

module.exports = { remember, get, has, clear, setPauseCheck, reject, isRejected, _resetRejected, jwtExpMs, getJsonWithToken, isUnauth, SKEW_MS, NO_EXP_TTL_MS };
