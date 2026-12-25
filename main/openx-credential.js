'use strict';
// 全局「内源凭证」（2026-11-29，任务书 A2）：
//   ① 按需取：Hub 启动时不开任何 Edge；只有真的要用（下载 / 查更新兜底 / 记下载量）的地方调 getToken 才取；
//   ③ 多重兜底：先复制本机 Edge 登录态开无头 Edge → 拿不到再用全新空白配置（靠 Windows 域单点登录，负责人 11-29 公司电脑实测 1 台约 15 秒）；
//      都失败返回 null 和一句人话原因，5 分钟内不再自动重试（用户手动操作 interactive:true 不受冷却限制）；
//   ④ 遇 401（JWT 绑 IP，换网络会失效）→ 作废、重取一次（force，不受冷却限制）。
// 不复制 Chrome 配置：Chrome 新版 Cookie 用应用绑定加密，复制出来别的程序解不开；空白配置已覆盖平时只用 Chrome 登录的同事。
const openxSource = require('../core/app-update/openx-source');
const capture = require('./company-edge-capture');
const { findEdge } = require('./edge-headless');
const tokenCache = require('./openx-token-cache');
const { createCodehubSilentAuth } = require('../core/codehub-silent-auth');

const COOLDOWN_MS = 5 * 60 * 1000;
// 第一趟（复制 Edge 登录态）页面阶段最多等这么久（评审 Claude P2-1）：登不上就尽快转空白配置，手动检查不至于转近 2 分钟。
const COPY_PAGE_MS = 20000;
const CLICK_LOGIN_AFTER_MS = 4000;

const TOKEN_SCRIPT = `(async () => {
  let token = '';
  try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
  if (token) return { token };
  window.__hubLoginSeenAt = window.__hubLoginSeenAt || Date.now();
  if (!window.__hubLoginClicked && Date.now() - window.__hubLoginSeenAt >= ${CLICK_LOGIN_AFTER_MS}) {
    window.__hubLoginClicked = true;
    for (const el of Array.from(document.querySelectorAll('a, button, span, div'))) {
      const r = el.getBoundingClientRect();
      if (!r || r.width < 16 || r.height < 12 || r.top > 120) continue;
      const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (text === '登录' || text === '立即登录') { el.click(); break; }
    }
  }
  return { needsLogin: true };
})()`;

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// 换配置也没用的失败（不再试空白配置）。
const HOPELESS_RE = /没有找到 Edge|错误页|启动失败|没有启动/;

function defaultEnabled(env = process.env, versions = process.versions) {
  const v = String(env.AI_HUB_OPENX_LOGIN_LIST || '').trim();
  if (v === '0') return false;
  if (!openxSource.active(env, versions)) return false;
  if (v === '1') return true;
  return !!(versions && versions.electron);
}

// 取不到再走一次复制本机 Edge 登录态的老路；用户退出 w3 登录（暂停）时不再自动取。
let w3CenterRef = null;
const { pausedResult, canFallback, BUSY_EDGE_WAIT_MS } = require('./w3-login-route');
function setW3Center(c) {
  w3CenterRef?.off?.('logout', tokenCache.clear);
  w3CenterRef = c || null;
  w3CenterRef?.on?.('logout', tokenCache.clear);
  tokenCache.setPauseCheck(() => !!pausedResult(w3CenterRef));
}

function createOpenxCredential(opts = {}) {
  const hasCustomRunInEdge = Object.prototype.hasOwnProperty.call(opts, 'runInEdge') && opts.runInEdge !== undefined;
  const {
    env = process.env,
    logger = console,
    runInEdge = capture.runInEdge,
    findEdgeFn = findEdge,
    // 「检查更新」借登录会和本次点击另记的那 1 次浏览重复（与下载记账会话同样先开首页）。
    pageUrl = () => { const u = openxSource.downloadPageUrl(); try { return new URL(u).origin + '/'; } catch (_) { return u; } },
    enabled = () => defaultEnabled(env),
    now = Date.now,
    budgetMs = openxSource.LOGIN_BUDGET_MS,
    w3Center = () => w3CenterRef,
    silentAuth: silentAuthOpt = undefined,
    fetchImpl = null,
  } = opts;
  const silentAuth = silentAuthOpt !== undefined
    ? (silentAuthOpt || null)
    : ((!hasCustomRunInEdge || String(env.AI_HUB_CODEHUB_SILENT_AUTH || '').trim() === '1') && String(env.AI_HUB_CODEHUB_SILENT_AUTH || '').trim() !== '0'
      ? createCodehubSilentAuth({ env, fetchImpl, now, logger })
      : null);
  let inflight = null, cooldownUntil = 0;
  let last = { ok: false, reason: '', permanent: false, at: 0, via: '', tookMs: 0, reasons: [] };
  const listeners = new Set();

  const paused = () => pausedResult(w3Center());
  const peek = () => paused() ? '' : tokenCache.get(now());
  function failure() { return { reason: last.reason || '还没拿到内源登录口令', permanent: !!last.permanent }; }

  async function acquire(reason) {
    const startedAt = now();
    const done = (ok, extra) => { last = { ok, at: now(), tookMs: now() - startedAt, reasonFor: String(reason || '').slice(0, 20), ...extra }; };
    const url = String(pageUrl() || '');
    let host = '';
    let origin = '';
    try { const parsed = new URL(url); host = parsed.host; origin = parsed.origin; } catch (_) {}
    if (!host) { done(false, { reason: '没有内源页面地址', permanent: true }); return null; }
    const budget = Math.max(1000, Number(env.AI_HUB_OPENX_LOGIN_MS) || budgetMs);

    // 2026-12-08：若本机 CodeAgent 30 分钟内 SSO Cookie 仍有效，先免无头 Edge 毫秒级换取 24h OpenX JWT；过期时 0 ms 跳过。
    if (silentAuth && origin && !paused()) {
      try {
        const fastTok = await silentAuth.tryExchangeOpenxJwt({
          openxOrigin: origin,
          ...(fetchImpl ? { fetchImpl } : {}),
          signal: AbortSignal.timeout(Math.min(5000, budget)),
        });
        const signOut = paused();
        if (signOut) { done(false, { reason: signOut.error }); return null; }
        if (fastTok && !tokenCache.isRejected(fastTok) && tokenCache.remember(fastTok, now())) {
          done(true, { reason: '', via: 'codeagent-sso' });
          cooldownUntil = 0;
          logger.info?.(`[openx-credential] 已免浏览器换取内源登录口令（${now() - startedAt} ms，用途 ${reason || '-'}）`);
          for (const fn of listeners) { try { fn(); } catch (_) {} }
          return fastTok;
        }
      } catch { /* 免浏览器换票失败时无缝继续走 Edge */ }
    }

    const center = (() => { try { const c = w3Center(); return c && c.enabled() ? c : null; } catch { return null; } })();
    // 若 w3 登录中心已持有有效单点 Cookie，直接用纯 HTTP 单跳重定向在毫秒级换取 24h OpenX JWT，零 BrowserWindow / 零外部 Edge。
    if (center && origin && !paused() && typeof center.peekSsoCookiesForHost === 'function') {
      const w3Cookie = center.peekSsoCookiesForHost(host) || '';
      if (w3Cookie) {
        try {
          const loginUrl = `${origin}/openxApi/index/admin/login?redirectUrl=${encodeURIComponent(`${origin}/callback.html`)}`;
          const timeoutMs = Math.min(5000, budget);
          let status = 0;
          let loc = '';
          if (typeof fetchImpl === 'function') {
            const res = await fetchImpl(loginUrl, {
              method: 'GET',
              headers: { Cookie: w3Cookie, Accept: 'text/html,application/json' },
              redirect: 'manual',
              cache: 'no-store',
              signal: AbortSignal.timeout(timeoutMs),
            });
            status = Number(res?.status) || 0;
            loc = String(res?.headers?.get?.('location') || '');
          } else {
            const res = await require('../core/w3-login/http').nodeRequest({
              url: loginUrl,
              method: 'GET',
              headers: { Cookie: w3Cookie, Accept: 'text/html,application/json' },
              timeoutMs,
              signal: AbortSignal.timeout(timeoutMs),
            });
            status = Number(res?.status) || 0;
            loc = String(res?.headers?.location || '');
          }
          const signOut = paused();
          if (signOut) { done(false, { reason: signOut.error }); return null; }
          if (status >= 300 && status < 400 && loc) {
            const locUrl = new URL(loc, origin);
            const cand = locUrl.origin === origin ? String(locUrl.searchParams.get('token') || '').trim() : '';
            const safeTok = cand && Buffer.byteLength(cand, 'utf8') <= 16384 && !/[\x00-\x20\x7f]/.test(cand) ? cand : '';
            if (safeTok && !tokenCache.isRejected(safeTok) && tokenCache.remember(safeTok, now())) {
              done(true, { reason: '', via: 'w3-sso-http' });
              cooldownUntil = 0;
              logger.info?.(`[openx-credential] 已由 W3 单点登录免浏览器换取内源登录口令（${now() - startedAt} ms，用途 ${reason || '-'}）`);
              for (const fn of listeners) { try { fn(); } catch (_) {} }
              return safeTok;
            }
          }
        } catch { /* 免浏览器换票失败时无缝继续走内置分区或 Edge */ }
      }
    }

    const hasEdge = !!findEdgeFn(env);
    if (!center && !hasEdge) { done(false, { reason: '本机没有找到 Edge 浏览器', permanent: true }); cooldownUntil = now() + COOLDOWN_MS; return null; }
    const reasons = [];
    // 有登录中心：先在它的临时页面里取（内置分区带着 w3 单点登录，无需本机安装外部 Edge），再在有 Edge 时兜底复制登录态；没有中心就照旧两趟。
    const passes = center ? (hasEdge ? ['center', 'copy'] : ['center']) : ['copy', 'blank'];
    let centerBusy = false;
    for (const pass of passes) {
      const copyLoginState = pass === 'copy';
      let r;
      const pageMs = copyLoginState ? Math.min(COPY_PAGE_MS, Math.max(1000, budget - 2000)) : Math.max(1000, budget - 2000);
      const opts = { url, readyUrl: new RegExp('^https://' + escapeRe(host) + '/', 'i'), script: TOKEN_SCRIPT, accept: v => !!(v && v.token),
        signal: AbortSignal.timeout(budget), timeoutMs: pageMs, loginGraceMs: Math.max(1000, pageMs - 2000),
        tag: 'hub-edge-openx-token', logger, env, copyLoginState };
      try {
        if (pass === 'center') r = await center.withPage({ feature: 'openx-token', signal: opts.signal }, page => runInEdge({ ...opts, page, signal: page.signal || opts.signal }));
        else {
          if (center && !centerBusy && await center.closeIdle() === false) break;
          if (paused()) break;
          r = await runInEdge(centerBusy ? { ...opts, edgeWaitMs: BUSY_EDGE_WAIT_MS } : opts);
        }
      } catch (error) { r = { ok: false, error: String((error && error.message) || error) }; }
      const signOut = paused();
      if (signOut) { done(false, { reason: signOut.error }); return null; }
      const token = r && r.ok && r.value ? r.value.token : '';
      if (token && tokenCache.isRejected(token)) { reasons.push('复制登录态：带回的是刚被内源拒绝的旧口令'); continue; }
      if (token && tokenCache.remember(token, now())) {
        done(true, { reason: '', via: pass === 'center' ? 'w3-center' : copyLoginState ? 'edge-copy' : 'edge-blank' });
        cooldownUntil = 0;
        logger.info?.(`[openx-credential] 已拿到内源登录口令（${pass === 'center' ? 'w3 登录中心' : copyLoginState ? '复制 Edge 登录态' : '全新空白配置'}，${now() - startedAt} ms，用途 ${reason || '-'}）`);
        for (const fn of listeners) { try { fn(); } catch (_) {} }
        return token;
      }
      const why = r && r.needsLogin ? 'Edge 里没登录上内源' : String((r && r.error) || '没拿到口令').slice(0, 80);
      reasons.push(`${pass === 'center' ? 'w3 登录中心' : copyLoginState ? '复制登录态' : '空白配置'}：${why}`);
      if (pass === 'center') {
        if (!canFallback(r, { readOnly: true })) break;
        centerBusy = r.busy === true;
      }
      if (HOPELESS_RE.test(String((r && r.error) || ''))) break;
    }
    done(false, { reason: reasons.join('；'), reasons });
    cooldownUntil = now() + COOLDOWN_MS;
    logger.info?.(`[openx-credential] 没拿到内源登录口令（${reasons.join('；')}，${now() - startedAt} ms），5 分钟内不再自动重试`);
    return null;
  }

  function getToken({ reason = '', interactive = false, force = false, exclude = '' } = {}) {
    const signOut = paused();
    if (signOut) {
      last = { ...last, ok: false, reason: signOut.error, permanent: false };
      return Promise.resolve(null);
    }
    if (exclude) tokenCache.reject(exclude);
    const t = peek();
    if (t) return Promise.resolve(t);
    if (!enabled()) { last = { ...last, ok: false, reason: '不是公司版或已关闭借登录', permanent: true }; return Promise.resolve(null); }
    if (inflight) return inflight;
    if (!interactive && !force && now() < cooldownUntil) return Promise.resolve(null);
    inflight = acquire(reason).catch(() => null).finally(() => { inflight = null; });
    return inflight;
  }

  async function fetchJson(fetchImpl, url, { reason = '', acquire = true, interactive = false, signal = null, timeoutMs = 8000 } = {}) {
    let tok = acquire ? await getToken({ reason, interactive }) : peek();
    if (!tok) return { ok: false, noToken: true, ...failure() };
    let r = await tokenCache.getJsonWithToken(fetchImpl, url, { signal, timeoutMs, now });
    if (r.unauth && acquire) {
      tok = await getToken({ reason, force: true, exclude: tok });
      if (tok) r = await tokenCache.getJsonWithToken(fetchImpl, url, { signal, timeoutMs, now });
    }
    return r;
  }

  function onToken(fn) { if (typeof fn === 'function') listeners.add(fn); return () => listeners.delete(fn); }
  function resetCooldown() { cooldownUntil = 0; }
  function diagnostics() {
    return { hasToken: !!peek(), inflight: !!inflight, cooldownSec: Math.max(0, Math.round((cooldownUntil - now()) / 1000)),
      last: { ok: last.ok, reason: last.reason || '', via: last.via || '', at: last.at ? new Date(last.at).toISOString() : '', tookMs: last.tookMs || 0 } };
  }
  return { getToken, fetchJson, peek, hasToken: () => !!peek(), invalidate: () => tokenCache.clear(), onToken, resetCooldown, failure, diagnostics, enabled };
}

// 全进程共用一个（Hub 主进程各处 require 同一份）。测试可 _setShared 换成假的。
let shared = null;
function sharedCredential() { if (!shared) shared = createOpenxCredential(); return shared; }
function _setShared(c) { shared = c || null; }

module.exports = { createOpenxCredential, sharedCredential, _setShared, setW3Center, TOKEN_SCRIPT, COOLDOWN_MS, defaultEnabled };
