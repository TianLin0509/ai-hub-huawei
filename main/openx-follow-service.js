'use strict';
const path = require('path');
const { createOpenxFollow, API_BASE, PROJECT_PAGE } = require('../core/openx-follow');

function mockBaseUrl(env = process.env) {
  const raw = String(env.AI_HUB_OPENX_FOLLOW_MOCK_URL || '').trim().replace(/\/+$/, '');
  return /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(raw) ? raw : '';
}

function defaultFetch() {
  try { const e = require('electron'); if (e && e.net && typeof e.net.fetch === 'function') return (...a) => e.net.fetch(...a); } catch (_) {}
  return globalThis.fetch;
}

async function fetchBody(fetchImpl, url, token, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: token ? { Authorization: 'Bearer ' + token } : {}, signal: ac.signal, cache: 'no-store', redirect: 'error' });
    let body = null;
    try { body = JSON.parse(String(await res.text()).trim()); } catch (_) {}
    const status = res && res.status;
    if (status === 401 || status === 403 || (body && /^(401|403)$/.test(String(body.code)))) return { ok: false, unauth: true };
    if (!res || !res.ok) return { ok: false, reason: `HTTP ${status}` };
    return { ok: true, body };
  } catch (error) {
    return { ok: false, reason: ac.signal.aborted ? '超时没响应' : String((error && error.message) || error).slice(0, 80) };
  } finally { clearTimeout(timer); }
}

function createOpenxFollowService({ env = process.env, logsDir = '', enabled = () => true, credential = null, fetchImpl = null, logger = console, now = Date.now, timeoutMs = 8000 } = {}) {
  const mock = mockBaseUrl(env);
  const fetchFn = () => fetchImpl || defaultFetch();
  const cred = () => credential || require('./openx-credential').sharedCredential();

  async function getJson(url, { acquire = false } = {}) {
    if (mock) return fetchBody(fetchFn(), url, '', timeoutMs);
    const c = cred();
    let tok = acquire ? await c.getToken({ reason: 'follow', interactive: true }) : c.peek();
    if (!tok) return { ok: false, noToken: true, reason: acquire ? (c.failure?.().reason || '') : '' };
    let r = await fetchBody(fetchFn(), url, tok, timeoutMs);
    if (r.unauth && acquire) {
      tok = await c.getToken({ reason: 'follow', force: true, exclude: tok });
      if (tok) r = await fetchBody(fetchFn(), url, tok, timeoutMs);
    }
    return r;
  }

  const core = createOpenxFollow({ getJson, apiBase: mock ? mock + '/openxApi' : API_BASE, enabled });

  function log(entry) {
    if (!logsDir) return;
    try { require('../core/log-rotate.js').appendRotating(path.join(logsDir, 'hub-follow.log'), JSON.stringify({ at: new Date(now()).toISOString(), ...entry }) + '\n'); } catch (_) {}
  }

  async function follow({ via = '' } = {}) {
    const t0 = now();
    const r = await core.followIfNeeded();
    const event = r.action === 'already' ? 'follow-already' : r.ok ? 'follow-ok' : r.action === 'skipped' ? 'follow-skipped' : 'follow-failed';
    log({ event, via: String(via || '').slice(0, 20), tookMs: now() - t0, ...(r.reason ? { reason: r.reason } : {}), ...(r.confirmed === false ? { unconfirmed: true } : {}) });
    if (!r.ok && r.action === 'failed') logger.info?.(`[openx-follow] 关注 AI HUB 没成功（${r.reason}），不影响反馈`);
    return { ok: !!r.ok, action: r.action, followed: r.followed === true, ...(r.ok ? {} : { reason: String(r.reason || '').slice(0, 120) }),
      ...(r.needLogin ? { needLogin: true } : {}), ...(!r.ok && PROJECT_PAGE ? { canOpenPage: true } : {}) };
  }

  // 一键打开内源项目页（地址只取内源配置，不接受界面传来的地址）。
  async function openPage({ openExternal } = {}) {
    if (!PROJECT_PAGE) return { ok: false };
    const open = openExternal || (url => require('electron').shell.openExternal(url));
    try { await open(PROJECT_PAGE); log({ event: 'open-page' }); return { ok: true }; } catch { return { ok: false }; }
  }

  return { state: opts => core.state(opts || {}), follow, openPage };
}

function registerOpenxFollowIpc(ipcMain, service) {
  ipcMain.handle('hub-follow:state', async (_e, opts) => { try { return await service.state({ local: !!(opts && opts.local) }); } catch (e) { return { enabled: false, followed: null }; } });
  ipcMain.handle('hub-follow:follow', async (_e, payload) => { try { return await service.follow(payload || {}); } catch (e) { return { ok: false, action: 'failed', followed: false }; } });
  ipcMain.handle('hub-follow:open-page', async () => { try { return await service.openPage(); } catch (e) { return { ok: false }; } });
}

module.exports = { createOpenxFollowService, registerOpenxFollowIpc, mockBaseUrl };
