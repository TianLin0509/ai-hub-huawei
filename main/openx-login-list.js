'use strict';
// 借本人 Edge 登录查内源版本列表（R63，2026-11-28）：检查更新的第三条路。
// 背景：内源「版本列表」接口（by_project_id）11-27 起匿名回「未认证的请求」，客户端改读版本索引（by_id 匿名可读）；
// 索引也读不到（by_id 被收紧、索引过期）时，这里复用公司页面取数那套无头 Edge（main/company-edge-capture.js runInEdge：
// 以 Authorization: Bearer 头发出；只带 cookie 不行）调同源的版本列表接口，并顺带取最近几个程序版本的详情（附件列表）。
// buildLoginListScript 留作同一套接口用法的参照（单测仍覆盖）。
// 什么时候调用由 core/app-update/openx-source.js 决定（listViaLogin：Pages 索引、版本索引和匿名列表都不行时，同一轮只开一次）。
const openxSource = require('../core/app-update/openx-source');
const openxConfig = require('../core/app-update/openx-config');
const tokenCache = require('./openx-token-cache');

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return (...args) => electron.net.fetch(...args);
  } catch (_) {}
  return globalThis.fetch;
}

const PAGE_SIZE = 100;
const MAX_PAGES = 3;
const DETAIL_COUNT = 8;
// 组件版本另取详情的上限（同一轮正在找的组件版本名 / 指定 id）。
const MAX_WANTED = 8;
// 页面里点一次顶栏「登录」前先等这么久（下载页允许匿名浏览、没自动跳单点登录时；与下载记账同一做法）。
const CLICK_LOGIN_AFTER_MS = 4000;

// want：这一轮正在找的组件版本名（如 ppt-doctor-2.0.7，已去掉开头的 v）；detailIds：指定要取详情的版本 id。
function buildLoginListScript({ apiPath, projectId, pageSize = PAGE_SIZE, maxPages = MAX_PAGES, detailCount = DETAIL_COUNT, clickLoginAfterMs = CLICK_LOGIN_AFTER_MS, want = [], detailIds = [] } = {}) {
  const wants = (Array.isArray(want) ? want : []).map(w => String(w || '').trim().replace(/^v/i, '').toLowerCase()).filter(Boolean).slice(0, MAX_WANTED);
  const ids = (Array.isArray(detailIds) ? detailIds : []).map(String).filter(Boolean).slice(0, MAX_WANTED);
  const cfg = JSON.stringify({ apiPath: String(apiPath || ''), projectId: Number(projectId) || 0, pageSize, maxPages, detailCount, clickLoginAfterMs, wants, ids, maxWanted: MAX_WANTED });
  return `(async () => {
    const cfg = ${cfg};
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    if (!token) {
      // 停在匿名浏览：过一会儿点一次顶栏「登录」触发单点登录（每个页面只点一次）。
      window.__hubLoginSeenAt = window.__hubLoginSeenAt || Date.now();
      if (!window.__hubLoginClicked && Date.now() - window.__hubLoginSeenAt >= cfg.clickLoginAfterMs) {
        window.__hubLoginClicked = true;
        for (const el of Array.from(document.querySelectorAll('a, button, span, div'))) {
          const r = el.getBoundingClientRect();
          if (!r || r.width < 16 || r.height < 12 || r.top > 120) continue;
          const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (text === '登录' || text === '立即登录') { el.click(); break; }
        }
      }
      return { needsLogin: true, reason: 'no-token' };
    }
    const headers = { Authorization: 'Bearer ' + token };
    const get = async url => {
      const r = await fetch(url, { headers, credentials: 'include', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000) });
      let body = null;
      try { body = await r.json(); } catch (_) {}
      return { status: r.status, body };
    };
    const unauth = r => r.status === 401 || r.status === 403 || !!(r.body && /^(401|403)$/.test(String(r.body.code)));
    const good = r => !!(r.body && String(r.body.code) === '0' && r.body.data);
    const listUrl = n => cfg.apiPath + 'by_project_id?projectId=' + cfg.projectId + '&currentPage=' + n + '&pageSize=' + cfg.pageSize;
    const trim = x => ({ id: x.id, version: String(x.version == null ? '' : x.version), releaseTime: String(x.releaseTime || '') });
    let first;
    try { first = await get(listUrl(1)); } catch (e) { return { ok: false, reason: 'list-fetch-' + String(e && e.name || 'error') }; }
    if (unauth(first)) return { needsLogin: true, reason: 'list-unauth' };
    if (!good(first) || !Array.isArray(first.body.data.records)) return { ok: false, reason: 'list-bad-' + first.status };
    const data = first.body.data;
    const total = Number(data.total) || 0;
    const pages = Math.min(cfg.maxPages, total ? Math.ceil(total / cfg.pageSize) : 1);
    let partial = false;
    const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => get(listUrl(i + 2))
      .then(r => (good(r) && Array.isArray(r.body.data.records) ? r.body.data.records : (partial = true, [])), () => (partial = true, []))));
    const records = [data.records, ...rest].flat().filter(x => x && x.id != null).map(trim);
    // 最近几个程序版本（版本名以数字版本号开头，不含 member-*）的附件列表；by_id 匿名可读时这些是多取的，被收紧时靠它找清单和更新包。
    const apps = records.filter(x => /^v?\\d+\\.\\d+\\.\\d+(?:\\s|$)/i.test(x.version.trim())).slice(0, cfg.detailCount);
    // 正在找的组件版本（版本名相同，或「<版本名> 后缀」），以及指定 id 的版本，也一起取详情（不重复取）。
    const norm = v => String(v || '').trim().replace(/^v/i, '').toLowerCase();
    const wanted = records.filter(x => !apps.includes(x) && (cfg.ids.includes(String(x.id)) || cfg.wants.some(w => norm(x.version) === w || norm(x.version).startsWith(w + ' '))));
    const pick = apps.concat(wanted.slice(0, cfg.maxWanted));
    const details = (await Promise.all(pick.map(x => get(cfg.apiPath + 'by_id?id=' + encodeURIComponent(x.id)).then(r => {
      if (!good(r)) return null;
      const d = r.body.data;
      const pkgs = Array.isArray(d.binaryPackages) ? d.binaryPackages : [];
      return { id: x.id, version: d.version != null ? String(d.version) : x.version,
        binaryPackages: pkgs.filter(Boolean).map(p => ({ id: p.id, originalFileName: String(p.originalFileName || ''), url: String(p.url || ''), tag: String(p.tag || ''), urlSource: p.urlSource })) };
    }, () => null)))).filter(Boolean);
    return { ok: true, records, total, name: typeof data.name === 'string' ? data.name : '', details, partial, token };
  })()`;
}

async function listWithToken({ fetchImpl, apiUrl, projectId, want = [], detailIds = [], timeoutMs = 8000, signal = null, pageSize = PAGE_SIZE, maxPages = MAX_PAGES, detailCount = DETAIL_COUNT }) {
  const norm = v => String(v || '').trim().replace(/^v/i, '').toLowerCase();
  const wants = (Array.isArray(want) ? want : []).map(norm).filter(Boolean).slice(0, MAX_WANTED);
  const ids = (Array.isArray(detailIds) ? detailIds : []).map(String).filter(Boolean).slice(0, MAX_WANTED);
  const get = url => tokenCache.getJsonWithToken(fetchImpl, url, { signal, timeoutMs });
  const listUrl = n => `${apiUrl}by_project_id?projectId=${Number(projectId) || 0}&currentPage=${n}&pageSize=${pageSize}`;
  const first = await get(listUrl(1));
  if (!first.ok) return first;
  if (signal && signal.aborted) return { ok: false, reason: '已取消' };
  if (!Array.isArray(first.data.records)) return { ok: false, reason: '登录后的版本列表格式不对' };
  const total = Number(first.data.total) || 0;
  const pages = Math.min(maxPages, total ? Math.ceil(total / pageSize) : 1);
  let partial = false, unauth = false;
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => get(listUrl(i + 2))
    .then(r => (r.ok && Array.isArray(r.data.records) ? r.data.records : (r.unauth || r.noToken ? (unauth = true) : (partial = true), [])))));
  if (unauth) return { ok: false, unauth: true };
  // 分页途中已被取消（4 秒到点或外层取消）：不再拿已取消的信号接着按 id 取详情（合 C20 复审 P2-2）。
  if (signal && signal.aborted) return { ok: false, reason: '已取消' };
  const trim = x => ({ id: x.id, version: String(x.version == null ? '' : x.version), releaseTime: String(x.releaseTime || '') });
  const records = [first.data.records, ...rest].flat().filter(x => x && x.id != null).map(trim);
  const apps = records.filter(x => /^v?\d+\.\d+\.\d+(?:\s|$)/i.test(x.version.trim())).slice(0, detailCount);
  const wanted = records.filter(x => !apps.includes(x) && (ids.includes(String(x.id)) || wants.some(w => norm(x.version) === w || norm(x.version).startsWith(w + ' '))));
  // 指定 id 但不在取到的几页里的，也直接按 id 取。
  const extraIds = ids.filter(id => !records.some(x => String(x.id) === id)).map(id => ({ id, version: '' }));
  const pick = apps.concat(wanted.slice(0, MAX_WANTED), extraIds);
  const details = (await Promise.all(pick.map(x => get(`${apiUrl}by_id?id=${encodeURIComponent(x.id)}`).then(r => {
    if (r.unauth || r.noToken) unauth = true;
    if (!r.ok) return null;
    const pkgs = Array.isArray(r.data.binaryPackages) ? r.data.binaryPackages : [];
    return { id: x.id, version: r.data.version != null ? String(r.data.version) : x.version,
      binaryPackages: pkgs.filter(Boolean).map(p => ({ id: p.id, originalFileName: String(p.originalFileName || ''), url: String(p.url || ''), tag: String(p.tag || ''), urlSource: p.urlSource })) };
  })))).filter(Boolean);
  if (unauth) return { ok: false, unauth: true };
  return { ok: true, records, total, name: typeof first.data.name === 'string' ? first.data.name : '', details, partial };
}

function createOpenxAuthJson({ fetchImpl = defaultFetch() } = {}) {
  const fn = async (url, { signal = null, timeoutMs = 8000 } = {}) => {
    const r = await tokenCache.getJsonWithToken(fetchImpl, url, { signal, timeoutMs });
    return r.ok ? r.data : null;
  };
  fn.hasToken = () => tokenCache.has();
  return fn;
}


// 返回注入给 openx-source.setLoginLister 的函数：({ projectId, want, detailIds, tokenOnly }) → { ok, records, details, name } 或 { ok:false, reason, permanent }。
function createOpenxLoginLister({ env = process.env, logger = console, credential = null, apiUrl = openxConfig.api, fetchImpl = defaultFetch() } = {}) {
  const cred = () => credential || require('./openx-credential').sharedCredential();
  // signal / timeoutMs（#579 复审遗留）：调用方的取消信号和单次请求超时（不超过 8 秒）透传到每个请求。
  return async ({ projectId = openxSource.PROJECT_ID, want = [], detailIds = [], tokenOnly = false, signal = null, timeoutMs = 8000 } = {}) => {
    const perReq = Math.min(Number(timeoutMs) || 8000, 8000);
    if (!openxSource.active(env)) return { ok: false, reason: '不是公司版，不借 Edge 登录', permanent: true };
    const c = cred();
    const startedAt = Date.now();
    let token = tokenOnly ? c.peek() : await c.getToken({ reason: 'list' });
    if (!token) {
      if (tokenOnly) return { ok: false, reason: '没有可用的登录口令' };
      const f = c.failure();
      return { ok: false, reason: f.reason || 'Edge 里还没登录内源', permanent: !!f.permanent, tookMs: Date.now() - startedAt };
    }
    const run = () => listWithToken({ fetchImpl, apiUrl, projectId, want, detailIds, signal, timeoutMs: perReq }).catch(error => ({ ok: false, reason: String((error && error.message) || error) }));
    let t = await run();
    if (t.unauth && !tokenOnly && !(signal && signal.aborted)) {
      token = await c.getToken({ reason: 'list', force: true, exclude: token });
      if (token) t = await run();
    }
    const tookMs = Date.now() - startedAt;
    if (t.ok && t.records.length) {
      logger.info?.(`[app-update] 带登录口令查到内源版本 ${t.records.length} 个（${tookMs} ms）`);
      return { ok: true, records: t.records, details: t.details, name: t.name, partial: !!t.partial, tookMs, via: 'token' };
    }
    if (t.ok) return { ok: false, reason: '登录后的版本列表是空的', tookMs };
    if (t.unauth || t.noToken) return { ok: false, reason: 'Edge 里还没登录内源，或登录已过期', tookMs };
    return { ok: false, reason: `带登录口令查内源没成（${String(t.reason || '').slice(0, 60)}）`, tookMs };
  };
}

// 只在 Hub 程序（Electron）里默认开；纯 Node 跑的单测和脚本不开（免得测试在本机真的拉起 Edge）。
// AI_HUB_OPENX_LOGIN_LIST=0 关掉（排查用），=1 强制开（隔离验证用）。
function loginListEnabled(env = process.env, versions = process.versions) {
  const v = String(env.AI_HUB_OPENX_LOGIN_LIST || '').trim();
  if (v === '0') return false;
  if (v === '1') return true;
  return !!(versions && versions.electron);
}

module.exports = { createOpenxLoginLister, createOpenxAuthJson, listWithToken, buildLoginListScript, loginListEnabled, PAGE_SIZE, DETAIL_COUNT };
