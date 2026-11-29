'use strict';
// 借本人 Edge 登录读取内源社区黑板（2026-11-28，对照 main/openx-login-list.js R63）：
// query/by_id 接口要求登录（code 401）时，在绿区等隔离环境下无头复制 Edge 登录态读一次 community-board 描述。
const openxSource = require('../core/app-update/openx-source');
const openxConfig = require('../core/app-update/openx-config');
const capture = require('./company-edge-capture');
const { findEdge } = require('./edge-headless');
const { BOARD_RELEASE_NAME } = require('../core/community/openx-board');

const BUDGET_MS = 20000;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;

function buildBoardReadScript({ apiPath, releaseId }) {
  const cfg = JSON.stringify({
    apiPath: String(apiPath || ''),
    id: Number(releaseId) || 0,
    expectedVersion: BOARD_RELEASE_NAME,
  });
  return `(async () => {
    const cfg = ${cfg};
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    if (!token) return { needsLogin: true, reason: 'no-token' };
    const r = await fetch(cfg.apiPath + 'by_id?id=' + encodeURIComponent(cfg.id), {
      headers: { Authorization: 'Bearer ' + token },
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    const j = await r.json().catch(() => null);
    const code = j && String(j.code);
    if (r.status === 401 || r.status === 403 || code === '401' || code === '403') {
      return { needsLogin: true, reason: 'auth-' + (code || r.status) };
    }
    if (!r.ok || code !== '0' || !j.data) return { ok: false, reason: 'read-' + (code || r.status) };
    if (String(j.data.version || '').trim() !== cfg.expectedVersion) {
      return { ok: false, reason: 'version-mismatch' };
    }
    return { ok: true, description: String(j.data.description || '') };
  })()`;
}

function loginBoardEnabled(env = process.env, versions = process.versions) {
  const v = String(env.AI_HUB_OPENX_LOGIN_BOARD || '').trim();
  if (v === '0') return false;
  if (v === '1') return true;
  return openxSource.active(env, versions);
}

function createOpenxBoardReader({
  env = process.env,
  logger = console,
  runInEdge = null,
  findEdgeFn = findEdge,
  pageUrl = () => openxSource.downloadPageUrl(),
  apiUrl = openxConfig.api,
  now = Date.now,
  // 注入了 runInEdge 的测试仍走原来的页面脚本。
  credential = undefined,
  fetchImpl = null,
} = {}) {
  let cooldownUntil = 0;
  let inFlight = null;
  const edgeRun = runInEdge || capture.runInEdge;
  const cred = credential !== undefined ? credential : (runInEdge ? null : require('./openx-credential').sharedCredential());
  const fetchFn = () => fetchImpl || (() => { try { const e = require('electron'); if (e && e.net && typeof e.net.fetch === 'function') return (...a) => e.net.fetch(...a); } catch (_) {} return globalThis.fetch; })();

  async function readWithCredential(releaseId, { acquire = false, interactive = false } = {}) {
    const r = await cred.fetchJson(fetchFn(), `${apiUrl}by_id?id=${encodeURIComponent(releaseId)}`, { reason: 'board', acquire, interactive });
    if (!r.ok) return { ok: false, noToken: !!r.noToken, error: r.noToken ? '还没有内源登录口令（别处用到内源时会顺带拿到）' : (r.unauth ? '内源登录口令被拒' : String(r.reason || '读黑板失败')) };
    if (String((r.data && r.data.version) || '').trim() !== BOARD_RELEASE_NAME) return { ok: false, error: 'version-mismatch' };
    return { ok: true, description: String(r.data.description || '') };
  }

  return async ({ releaseId, signal = null, acquire = false, interactive = false } = {}) => {
    if (!loginBoardEnabled(env)) return { ok: false, error: '未启用 Edge 读取黑板' };
    if (signal && signal.aborted) return { ok: false, error: '已取消' };
    if (now() < cooldownUntil && !interactive) return { ok: false, error: 'Edge 读取黑板冷却中' };
    if (cred) {
      if (inFlight) return inFlight;
      if (!releaseId) return { ok: false, error: '缺少内源黑板配置' };
      inFlight = readWithCredential(releaseId, { acquire, interactive }).then(res => { if (!res.ok && !res.noToken && !(signal && signal.aborted)) cooldownUntil = now() + FAIL_COOLDOWN_MS; return res; },
        e => ({ ok: false, error: e && e.message ? e.message : String(e) })).finally(() => { inFlight = null; });
      return inFlight;
    }
    if (!findEdgeFn(env)) { cooldownUntil = now() + FAIL_COOLDOWN_MS; return { ok: false, error: '本机没有找到 Edge' }; }
    const url = String(pageUrl() || '');
    let host = '', apiPath = '';
    try { host = new URL(url).host; apiPath = new URL(apiUrl).pathname; } catch (_) {}
    if (!host || !apiPath || !releaseId) return { ok: false, error: '缺少内源黑板配置' };
    if (inFlight) return inFlight;

    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    inFlight = (async () => {
      try {
        const res = await edgeRun({
          url,
          readyUrl: new RegExp('^https://' + escaped + '/', 'i'),
          script: buildBoardReadScript({ apiPath, releaseId }),
          accept: v => !!v && !v.needsLogin,
          signal,
          timeoutMs: BUDGET_MS,
          loginGraceMs: Math.max(4000, BUDGET_MS - 4000),
          tag: 'hub-edge-community-board-read',
          logger,
          env,
        });
        const v = res && res.ok ? res.value : null;
        if (v && v.ok) return { ok: true, description: v.description };
        if (!(signal && signal.aborted)) cooldownUntil = now() + FAIL_COOLDOWN_MS;
        return { ok: false, error: (v && v.reason) || (res && res.error) || 'Edge 读取黑板失败' };
      } catch (e) {
        if (!(signal && signal.aborted)) cooldownUntil = now() + FAIL_COOLDOWN_MS;
        return { ok: false, error: e && e.message ? e.message : String(e) };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

// 借内源登录读收件配置 feedback-receiver.json（2026-11-29，第一阶段真机联调带回）：绿区匿名读内源全回 401，收件地址、黑板编号与
// 返回 { ok, json }，json 是解析后的对象，由 core/feedback-receiver-address.js 照常清洗；失败 10 分钟冷却，并发调用共用一次。
const RECEIVER_RELEASE = 'feedback-receiver';
const RECEIVER_FILE = 'feedback-receiver.json';
const RECEIVER_MAX_PAGES = 5;
const RECEIVER_MAX_BYTES = 64 * 1024;

function createOpenxReceiverReader({
  env = process.env,
  logger = console,
  apiUrl = openxConfig.api,
  projectId = openxConfig.projectId,
  fileSite = openxConfig.fileSite,
  now = Date.now,
  credential = undefined,
  fetchImpl = null,
  timeoutMs = 8000,
} = {}) {
  let cooldownUntil = 0, inFlight = null;
  const cred = credential !== undefined ? credential : require('./openx-credential').sharedCredential();
  const fetchFn = () => fetchImpl || (() => { try { const e = require('electron'); if (e && e.net && typeof e.net.fetch === 'function') return (...a) => e.net.fetch(...a); } catch (_) {} return globalThis.fetch; })();
  let siteHost = '', siteOrigin = '';
  try { const s = new URL(fileSite); siteHost = s.hostname.toLowerCase(); siteOrigin = s.origin; } catch (_) {}
  // 匿名下载：https、内源站点同域或子域、不带账号与锚点。
  const safeFile = u => { try { const x = new URL(String(u || '')); return x.protocol === 'https:' && siteHost && !x.username && !x.password && !x.hash && (x.hostname === siteHost || x.hostname.endsWith('.' + siteHost)) ? x.href : ''; } catch (_) { return ''; } };
  const safeAuthFile = u => { try { const x = new URL(String(u || '')); return siteOrigin && x.origin === siteOrigin && x.protocol === 'https:' && !x.username && !x.password && !x.hash ? x.href : ''; } catch (_) { return ''; } };
  const isHit = r => { const v = String((r && r.version) || '').trim().toLowerCase(); return r && r.id != null && (v === RECEIVER_RELEASE || v.startsWith(RECEIVER_RELEASE + ' ')); };

  async function getFile(url, token, signal) {
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchFn()(url, { headers: token ? { Authorization: 'Bearer ' + token } : {}, signal: ac.signal, cache: 'no-store', redirect: 'error' });
      let text;
      try { text = await require('../core/community/read-limited').readLimitedText(res, RECEIVER_MAX_BYTES); }
      catch (e) { return { ok: false, reason: e && e.code === 'BODY_TOO_LARGE' ? '附件过大' : '附件读不出' }; }
      let j = null; try { j = JSON.parse(text.trim()); } catch (_) {}
      if (res.status === 401 || res.status === 403 || (j && /^(401|403)$/.test(String(j.code)))) return { unauth: true };
      if (!res.ok || !j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, reason: `附件读不出（HTTP ${res.status}）` };
      return { ok: true, json: j };
    } catch (e) { return { ok: false, reason: ac.signal.aborted ? '附件超时没响应' : String((e && e.message) || e).slice(0, 80) }; }
    finally { clearTimeout(t); if (signal) signal.removeEventListener('abort', onAbort); }
  }

  async function run({ interactive, signal }) {
    const fetch = fetchFn();
    const opt = { reason: 'receiver', acquire: true, interactive, signal };
    let hits = [];
    for (let page = 1; page <= RECEIVER_MAX_PAGES && !hits.length; page++) {
      const r = await cred.fetchJson(fetch, `${apiUrl}by_project_id?projectId=${projectId}&currentPage=${page}&pageSize=100`, opt);
      if (!r.ok) { if (page === 1) return { ok: false, noToken: !!r.noToken, error: r.noToken ? '还没有内源登录口令' : String(r.reason || (r.unauth ? '内源登录口令被拒' : '读版本列表失败')) }; break; }
      const records = Array.isArray(r.data && r.data.records) ? r.data.records : [];
      hits = records.filter(isHit);
      if (records.length < 100) break;
    }
    if (!hits.length) return { ok: false, error: '内源上没有收件地址版本' };
    hits.sort((a, b) => (Date.parse(b.releaseTime || '') || 0) - (Date.parse(a.releaseTime || '') || 0));
    for (const rec of hits.slice(0, 3)) {
      if (signal && signal.aborted) return { ok: false, error: '已取消' };
      const d = await cred.fetchJson(fetch, `${apiUrl}by_id?id=${encodeURIComponent(rec.id)}`, opt);
      if (!d.ok) continue;
      const pkg = (Array.isArray(d.data && d.data.binaryPackages) ? d.data.binaryPackages : [])
        .find(p => p && String(p.originalFileName || '').toLowerCase() === RECEIVER_FILE && safeFile(p.url));
      if (!pkg) continue;
      const url = safeFile(pkg.url);
      let got = await getFile(url, '', signal);
      if (got.unauth) {
        const authUrl = safeAuthFile(url);
        if (!authUrl) got = { ok: false, reason: '附件要求登录，但地址不在内源站点同源下，不带口令' };
        else {
          const token = await cred.getToken({ reason: 'receiver', interactive });
          got = token ? await getFile(authUrl, token, signal) : { ok: false, noToken: true, reason: '附件要求登录、没有口令' };
        }
      }
      if (got.ok) return { ok: true, json: got.json };
      if (got.noToken) return { ok: false, noToken: true, error: got.reason };
    }
    return { ok: false, error: '读不到收件配置附件' };
  }

  return async ({ interactive = false, signal = null } = {}) => {
    if (!loginBoardEnabled(env)) return { ok: false, error: '未启用借登录读取内源' };
    if (!cred || typeof cred.fetchJson !== 'function') return { ok: false, error: '没有内源凭证' };
    if (!apiUrl || !projectId) return { ok: false, error: '缺少内源配置' };
    if (signal && signal.aborted) return { ok: false, error: '已取消' };
    if (now() < cooldownUntil && !interactive) return { ok: false, error: '借登录读收件配置冷却中' };
    if (inFlight) return inFlight;
    inFlight = run({ interactive, signal }).then(res => {
      if (!res.ok && !(signal && signal.aborted)) { cooldownUntil = now() + FAIL_COOLDOWN_MS; logger.info?.('[receiver-login] 借登录没读到收件配置：', res.error); }
      return res;
    }, e => { cooldownUntil = now() + FAIL_COOLDOWN_MS; return { ok: false, error: e && e.message ? e.message : String(e) }; }).finally(() => { inFlight = null; });
    return inFlight;
  };
}

module.exports = { createOpenxBoardReader, createOpenxReceiverReader, buildBoardReadScript, loginBoardEnabled, BUDGET_MS, FAIL_COOLDOWN_MS };
