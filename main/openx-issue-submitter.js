'use strict';
// 一键反馈直通内源 CodeHub Issue 的主进程提交器（2026-12-01；经 Claude/Codex 独立复审加固）：
//   1. 快速可达性探测（probeReachable）：3 秒超时 + 短时缓存，不在公司内网或内源异常时立刻识别，便于弹窗无缝回退 WeLink。
//   2. 借本人无头 Edge 登录态同源提交（submit）：复用 main/company-edge-capture.js 的 runInEdge，
//      先复制本机 Edge 登录态，仅在明确未登录（尚未进入写操作）时才试第二趟全新空白配置靠域单点登录；
//      在目标仓库页面内先只读确认已登录（GET /api/v4/user），再用 sessionStorage + window 双守卫确保单次 POST。
//   3. 严格防重（P0 审查加固）：
//      - 一旦页面脚本执行期间发生查询超时/断连/已取消/无返回/脚本异常，或服务端返回 0/502/503/504，
//        无法排除后端已建单，一律返回 { uncertain: true }，绝不跑第二趟、绝不自动回退 WeLink；
//      - 仅当确定「还未登录」（needsLogin / 页面还没登录好 / 页面没有打开）时才安全切换第二趟空白配置；
//      - 页面脚本在发 POST 前核对剩余时间（< 10 秒则直接中止并返回 uncertain: false，不发出高风险半截请求）。
//   4. 隐私红线：Cookie 与 CSRF 仅停留在页面内存，不回传主进程、不写盘、不打日志；结束立即回收无头进程树与临时目录。
const openxConfig = require('../core/app-update/openx-config');
const openxSource = require('../core/app-update/openx-source');
const capture = require('./company-edge-capture');
const { findEdge } = require('./edge-headless');
const { looksLikeWebPage } = require('../core/app-update/downloader');
const { createCodehubSilentAuth } = require('../core/codehub-silent-auth');

const PROBE_TIMEOUT_MS = 3000;
const PROBE_OK_CACHE_MS = 60 * 1000;
const PROBE_FAIL_CACHE_MS = 15 * 1000;
// 页面总预算严格大于脚本内部（/user 5s + POST 12s + 可选去 labels 重试 12s = 29s），避免 POST 途中被 runInEdge 截断。
const COPY_PAGE_MS = 38000;
const BLANK_PAGE_MS = 48000;
const TOTAL_BUDGET_MS = 75000;
const MIN_POST_WINDOW_MS = 14000;
const CLICK_LOGIN_AFTER_MS = 4000;
const DEDUPE_TTL_MS = 30 * 1000;
const UNCERTAIN_HOLD_MS = 10 * 60 * 1000;
const EDGE_POLL_MS = 350;
const EDGE_FIRST_POLL_MS = 200;
const EDGE_FIND_CACHE_MS = 60 * 1000;
const HOPELESS_RE = /没有找到 Edge|错误页|启动失败|没有启动/;
// 以下错误均发生在已进入目标页并开始执行页面脚本之后，无法排除 POST 已发出：一律按 uncertain 处理，停跑第二趟、禁自动回退。
const UNCERTAIN_EDGE_RE = /页面里的查询超时|页面里的查询没有返回内容|页面里的查询出错|和无头 Edge 的连接断了|已取消/;

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return (...args) => electron.net.fetch(...args);
    }
  } catch { /* 纯 Node 测试环境 */ }
  return globalThis.fetch;
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// 隔离 E2E 测试桩地址：只接受本机回环 http://127.0.0.1:<port>，生产环境为空、不生效。
function mockBaseUrl(env = process.env) {
  const raw = String(env.AI_HUB_OPENX_ISSUE_MOCK_URL || '').trim().replace(/\/+$/, '');
  return /^http:\/\/127\.0\.0\.1:\d{2,5}$/.test(raw) ? raw : '';
}

function issueSubmitEnabled(env = process.env, versions = process.versions) {
  if (mockBaseUrl(env)) return true;
  const flag = String(env.AI_HUB_OPENX_ISSUE || '').trim();
  if (flag === '0') return false;
  if (flag === '1') return true;
  if (!openxSource.active(env, versions)) return false;
  return !!(versions && versions.electron);
}

// 生成浏览器新建 Issue 页地址（2026-12-01 真机实测：CodeHub /issues/new 可直达表单但不认 URL 预填参数，标题与正文统一靠剪贴板粘贴）。
function buildNewIssueUrl(cfg = openxConfig.codehubIssue) {
  return String((cfg && cfg.newIssueUrl) || '').trim();
}

// 阶段 1 只读脚本（零 POST）：仅确认页面仍在目标内源 origin 且 GET /api/v4/user 返回有效用户；未登录时按需触发登录按钮。
function buildLoginCheckScript({ expectedOrigin = '', clickLoginAfterMs = CLICK_LOGIN_AFTER_MS } = {}) {
  const cfg = JSON.stringify({ expectedOrigin: String(expectedOrigin || '').trim(), clickLoginAfterMs });
  return `(async () => {
    const cfg = ${cfg};
    if (cfg.expectedOrigin && typeof location !== 'undefined' && location && location.origin && location.origin !== cfg.expectedOrigin) {
      return { stage: 'needs-login', ok: false };
    }
    const getCsrf = () => {
      try {
        const m = document.cookie.match(/(?:^|;\\s*)x_login_csrf_token=([^;]+)/);
        if (m && m[1]) return decodeURIComponent(m[1]);
      } catch (_) {}
      try {
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && meta.getAttribute('content')) return String(meta.getAttribute('content'));
      } catch (_) {}
      return '';
    };
    const tryClickLogin = () => {
      if (document.readyState && document.readyState !== 'complete') return;
      window.__hubIssueSeenAt = window.__hubIssueSeenAt || Date.now();
      if (!window.__hubIssueLoginClicked && Date.now() - window.__hubIssueSeenAt >= cfg.clickLoginAfterMs) {
        window.__hubIssueLoginClicked = true;
        for (const el of Array.from(document.querySelectorAll('a, button, span'))) {
          const r = el.getBoundingClientRect();
          if (!r || r.width < 16 || r.height < 12 || r.top > 120) continue;
          const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
          if (text === '登录' || text === '立即登录' || /^sign in$/i.test(text)) {
            try { el.click(); } catch (_) {}
            break;
          }
        }
      }
    };
    const csrf = getCsrf();
    const readHeaders = { Accept: 'application/json' };
    if (csrf) readHeaders['X-CSRF-Token'] = csrf;
    const userUrl = (cfg.expectedOrigin || '') + '/api/v4/user';
    try {
      const uRes = await fetch(userUrl, { credentials: 'include', mode: 'same-origin', redirect: 'manual', headers: readHeaders, cache: 'no-store', signal: AbortSignal.timeout(5000) });
      if (uRes.status === 200 && uRes.type !== 'opaqueredirect') {
        const uJson = await uRes.json().catch(() => null);
        if (uJson && (uJson.id || uJson.username)) return { stage: 'ready', ok: true };
      }
    } catch (_) {}
    tryClickLogin();
    return { stage: 'needs-login', ok: false };
  })()`;
}

// 阶段 2 写脚本（仅在主进程确认阶段 1 已登录并置 writePhaseEntered=true 后下发）：
//   - 写前先复核 location.origin === expectedOrigin 与剩余时间窗，若页面刚跳走或窗口不足则零 POST 干净退出；
//   - 用 sessionStorage + window 双守卫防止同源页面跳转后重跑 POST；
//   - 带 labels 返回确定未创建的 400/403/422 时去 labels 重试一次；
//   - status=0 / 5xx / 2xx 缺 iid 均返回 uncertain: true。
function buildPostIssueScript({
  projectId,
  title,
  description,
  labels = [],
  images = [],
  guardKey = '',
  expectedOrigin = '',
  deadlineAt = 0,
  apiTimeoutMs = 12000,
} = {}) {
  const cleanLabels = (Array.isArray(labels) ? labels : []).map(x => String(x || '').trim()).filter(Boolean).slice(0, 6);
  // 一键反馈附图（2026-12-10）：只带已校验过的 JPEG/PNG（name/type/base64），在页面内先传上传接口再建单。
  const cleanImages = (Array.isArray(images) ? images : []).filter(x => x && typeof x.data === 'string' && /^image\/(jpeg|png)$/.test(String(x.type || '')))
    .slice(0, 3).map(x => ({ name: String(x.name || 'screenshot.jpg').slice(0, 40), type: String(x.type), data: x.data }));
  const storageKey = 'hub_issue_sub_' + (String(guardKey || '').replace(/[^A-Za-z0-9_-]/g, '') || 'once');
  const cfg = JSON.stringify({
    projectId: Number(projectId) || 0,
    title: String(title || '').trim(),
    description: String(description || ''),
    labels: cleanLabels,
    images: cleanImages,
    storageKey,
    expectedOrigin: String(expectedOrigin || '').trim(),
    deadlineAt: Number(deadlineAt) || 0,
    minPostWindowMs: MIN_POST_WINDOW_MS,
    apiTimeoutMs,
  });
  return `(async () => {
    const cfg = ${cfg};
    if (!cfg.projectId || !cfg.title) return { stage: 'done', ok: false, code: 'bad-input', reason: '缺少仓库编号或反馈标题' };
    if (window.__hubIssueSubmitResult) return window.__hubIssueSubmitResult;

    const readGuard = () => {
      try { return sessionStorage.getItem(cfg.storageKey) || ''; } catch (_) { return ''; }
    };
    const writeGuard = val => {
      try { sessionStorage.setItem(cfg.storageKey, val); } catch (_) {}
    };

    const existing = readGuard();
    if (existing) {
      try {
        const parsed = JSON.parse(existing);
        if (parsed && parsed.stage === 'done') return parsed;
      } catch (_) {}
      return { stage: 'done', ok: false, code: 'uncertain', uncertain: true, reason: '提交已发出（页面曾跳转），结果未确认' };
    }
    if (window.__hubIssueSubmitStarted) {
      return { stage: 'done', ok: false, code: 'uncertain', uncertain: true, reason: '提交已发出但结果未确认' };
    }

    if (cfg.expectedOrigin && typeof location !== 'undefined' && location && location.origin && location.origin !== cfg.expectedOrigin) {
      return { stage: 'done', ok: false, code: 'needs-login', needsLogin: true, uncertain: false, reason: '页面已跳转离开内源，未发出提交请求' };
    }
    if (cfg.deadlineAt && (cfg.deadlineAt - Date.now()) < cfg.minPostWindowMs) {
      return { stage: 'done', ok: false, code: 'timeout', uncertain: false, reason: '等待内源登录耗时较长，未发出提交请求' };
    }

    const getCsrf = () => {
      try {
        const m = document.cookie.match(/(?:^|;\\s*)x_login_csrf_token=([^;]+)/);
        if (m && m[1]) return decodeURIComponent(m[1]);
      } catch (_) {}
      try {
        const meta = document.querySelector('meta[name="csrf-token"]');
        if (meta && meta.getAttribute('content')) return String(meta.getAttribute('content'));
      } catch (_) {}
      return '';
    };

    window.__hubIssueSubmitStarted = true;
    writeGuard('started');
    const finish = res => {
      const out = { stage: 'done', ...res };
      window.__hubIssueSubmitResult = out;
      try { writeGuard(JSON.stringify(out)); } catch (_) {}
      return out;
    };
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    const postCsrf = getCsrf();
    if (postCsrf) headers['X-CSRF-Token'] = postCsrf;
    const url = (cfg.expectedOrigin || '') + '/api/v4/projects/' + cfg.projectId + '/issues';

    const postOnce = async payload => {
      try {
        const r = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          mode: 'same-origin',
          redirect: 'manual',
          headers,
          body: JSON.stringify(payload),
          cache: 'no-store',
          signal: AbortSignal.timeout(cfg.apiTimeoutMs),
        });
        if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) {
          return { status: r.status || 302, ok: false, redirected: true, json: null, text: '' };
        }
        const text = await r.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        return { status: r.status, ok: r.ok, json, text: text.slice(0, 200) };
      } catch (e) {
        return { status: 0, ok: false, err: String((e && e.name) || (e && e.message) || 'fetch-error') };
      }
    };

    const imgLines = [];
    const imgFailed = [];
    for (let i = 0; i < cfg.images.length; i++) {
      const img = cfg.images[i];
      let md = '';
      const upMs = cfg.deadlineAt ? Math.min(15000, cfg.deadlineAt - Date.now() - cfg.minPostWindowMs - 2000) : 15000;
      if (upMs >= 3000) {
        try {
          const bin = atob(img.data);
          const bytes = new Uint8Array(bin.length);
          for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
          const fd = new FormData();
          fd.append('file', new Blob([bytes], { type: img.type }), img.name);
          const upHeaders = { Accept: 'application/json' };
          if (postCsrf) upHeaders['X-CSRF-Token'] = postCsrf;
          const ur = await fetch((cfg.expectedOrigin || '') + '/api/v4/projects/' + cfg.projectId + '/uploads', {
            method: 'POST', credentials: 'include', mode: 'same-origin', redirect: 'manual', headers: upHeaders, body: fd, cache: 'no-store', signal: AbortSignal.timeout(upMs),
          });
          if (ur.ok) {
            const j = await ur.json().catch(() => null);
            const m = j && typeof j.markdown === 'string' ? j.markdown.trim() : '';
            const u = j && typeof j.url === 'string' ? j.url.trim() : '';
            if (/^!\\[[^\\]\\n]*\\]\\((\\/[^)\\s]+|https:\\/\\/[^)\\s]+)\\)$/.test(m)) md = m;
            else if (/^(\\/[^\\s)]+|https:\\/\\/[^\\s)]+)$/.test(u)) md = '![' + img.name + '](' + u + ')';
          }
        } catch (_) {}
      }
      if (md) imgLines.push(md); else imgFailed.push(i);
    }
    let fullDescription = cfg.description;
    if (imgLines.length) fullDescription += '\\n\\n### 截图\\n\\n' + imgLines.join('\\n');
    if (imgFailed.length) fullDescription += '\\n\\n' + '（另有 ' + imgFailed.length + ' 张截图没能上传到内源，已私下送给维护人，不公开）';
    const imgResult = cfg.images.length ? { imagesUploaded: imgLines.length, imagesFailed: imgFailed } : {};

    const firstBody = { title: cfg.title, description: fullDescription };
    if (cfg.labels.length) firstBody.labels = cfg.labels.join(',');
    let res = await postOnce(firstBody);

    if (!res.ok && !res.redirected && cfg.labels.length && (res.status === 400 || res.status === 403 || res.status === 422)) {
      if (!cfg.deadlineAt || (cfg.deadlineAt - Date.now()) >= 5000) {
        res = await postOnce({ title: cfg.title, description: fullDescription });
      }
    }

    if (res.redirected) {
      return finish({
        ok: false,
        code: 'uncertain',
        uncertain: true,
        status: res.status || 302,
        reason: '内源接口发生重定向（HTTP ' + (res.status || 302) + '），已禁止自动跟随，无法确认是否已创建',
      });
    }

    if (res.ok && res.json && (res.json.iid != null || res.json.id != null)) {
      const iid = Number(res.json.iid ?? res.json.id) || 0;
      if (iid > 0) {
        const webUrl = typeof res.json.web_url === 'string' ? res.json.web_url : '';
        return finish({ ok: true, iid, webUrl, status: res.status, ...imgResult });
      }
    }
    if (res.ok) {
      return finish({
        ok: false,
        code: 'uncertain',
        uncertain: true,
        status: res.status,
        reason: '内源返回已受理（HTTP ' + res.status + '），但缺少 Issue 编号回执，无法确认是否已创建',
      });
    }
    if (res.status === 0 || res.status >= 500) {
      return finish({
        ok: false,
        code: 'uncertain',
        uncertain: true,
        status: res.status || 0,
        reason: res.status ? ('内源服务返回 ' + res.status + '，无法确认是否已创建') : ('提交请求发出后未收到确认响应（' + (res.err || '超时') + '）'),
      });
    }
    if (res.status === 401) {
      return finish({ ok: false, code: 'needs-login', needsLogin: true, status: 401, reason: '内源登录状态已过期' });
    }
    if (res.status === 403) {
      const detail = (res.json && (res.json.message || res.json.error)) || '';
      return finish({ ok: false, code: 'forbidden', status: 403, reason: '当前账号暂无接口提单权限' + (detail ? '（' + String(detail).slice(0, 60) + '）' : '') });
    }
    const msg = (res.json && (res.json.message || res.json.error)) || res.text || ('HTTP ' + res.status);
    return finish({ ok: false, code: 'api-error', status: res.status, reason: '内源接口返回 ' + res.status + '：' + String(msg).slice(0, 80) });
  })()`;
}

// 兼容单脚本封装（保留给旧单测直接调用）：顺序执行只读登录检查 + 写脚本。
function buildCreateIssueScript({
  projectId,
  title,
  description,
  labels = [],
  guardKey = '',
  expectedOrigin = '',
  deadlineAt = 0,
  clickLoginAfterMs = CLICK_LOGIN_AFTER_MS,
  apiTimeoutMs = 12000,
} = {}) {
  const readPart = buildLoginCheckScript({ expectedOrigin, clickLoginAfterMs });
  const writePart = buildPostIssueScript({ projectId, title, description, labels, guardKey, expectedOrigin, deadlineAt, apiTimeoutMs });
  return `(async () => {
    const check = await (${readPart});
    if (!check || check.stage !== 'ready') return check || { stage: 'needs-login', ok: false };
    return await (${writePart});
  })()`;
}

function createOpenxIssueSubmitter(opts = {}) {
  const hasCustomRunInEdge = Object.prototype.hasOwnProperty.call(opts, 'runInEdge') && opts.runInEdge !== undefined;
  const hasCustomFetch = Object.prototype.hasOwnProperty.call(opts, 'fetchImpl') && opts.fetchImpl !== undefined;
  const {
    env = process.env,
    versions = process.versions,
    logger = console,
    config = openxConfig.codehubIssue,
    // 2026-12-06：默认经 w3 登录中心（「空白配置」那一趟在它的临时页面里跑）；关着时与原来一样。
    runInEdge = require('./w3-login-route').centerRunInEdge('issue'),
    findEdgeFn = findEdge,
    fetchImpl = defaultFetch(),
    now = Date.now,
    copyPageMs = COPY_PAGE_MS,
    blankPageMs = BLANK_PAGE_MS,
    totalBudgetMs = TOTAL_BUDGET_MS,
    silentAuth: silentAuthOpt = undefined,
  } = opts;
  // 2026-12-08：免无头浏览器直连优先（CodeAgent xAuthToken / 环境变量 / 已登录 codehub-cli），无可用静默凭据时无缝回退无头 Edge。
  // 单测注入自定义 runInEdge 且未显式传入 silentAuth 时默认不扫描宿主机真实凭据，避免干扰 Edge 回归测试。
  const silentAuth = silentAuthOpt !== undefined
    ? (silentAuthOpt || null)
    : ((!hasCustomRunInEdge || String(env.AI_HUB_CODEHUB_SILENT_AUTH || '').trim() === '1') && String(env.AI_HUB_CODEHUB_SILENT_AUTH || '').trim() !== '0'
      ? createCodehubSilentAuth({ env, fetchImpl: hasCustomFetch ? fetchImpl : null, now, logger })
      : null);
  let probeCache = null; // { at, ok, reason }
  let edgeCache = null; // { at, ok }
  // w3 登录中心开着时先走它（不碰用户自己的 Edge 资料），复制登录态作兜底。
  let preferredCopyLoginState = !require('./w3-login-route').centerEnabled();
  const recentSubmits = new Map(); // fingerprint -> { at, promise, result }

  function w3Paused() {
    try {
      const route = require('./w3-login-route');
      return route.pausedResult(route.getCenter());
    } catch {
      return null;
    }
  }

  function silentCandidate() {
    if (!silentAuth || !config || !config.origin || w3Paused()) return { available: false, source: '', cached: false };
    try {
      return silentAuth.probeCandidate({ origin: config.origin }) || { available: false, source: '', cached: false };
    } catch {
      return { available: false, source: '', cached: false };
    }
  }

  function pruneRecent() {
    const t = now();
    for (const [k, v] of recentSubmits.entries()) {
      const ttl = v.result && v.result.uncertain ? UNCERTAIN_HOLD_MS : DEDUPE_TTL_MS;
      if (!v.promise && t - v.at > ttl) recentSubmits.delete(k);
    }
  }

  function hasEdge({ force = false } = {}) {
    if (mockBaseUrl(env)) return env.AI_HUB_OPENX_ISSUE_MOCK_NO_EDGE !== '1';
    if (!force && edgeCache && now() - edgeCache.at < EDGE_FIND_CACHE_MS) return edgeCache.ok;
    let ok = false;
    try { ok = !!findEdgeFn(env); } catch { ok = false; }
    edgeCache = { at: now(), ok };
    return ok;
  }

  function enabled() {
    if (mockBaseUrl(env)) return true;
    return !!(config && config.origin && config.projectId && issueSubmitEnabled(env, versions));
  }

  // 快速可达性探测（不发任何提交，只验证公司内网是否连得上 CodeHub 主机）。
  async function probeReachable({ force = false, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
    if (!enabled()) return { ok: false, enabled: false, reason: '当前运行环境未启用内源反馈' };
    const mock = mockBaseUrl(env);
    if (!force && probeCache) {
      const ttl = probeCache.ok ? PROBE_OK_CACHE_MS : PROBE_FAIL_CACHE_MS;
      if (now() - probeCache.at < ttl) return { ...probeCache, enabled: true, cached: true };
    }
    const probeUrl = mock ? `${mock}/probe` : `${config.origin}/api/v4/projects/${config.projectId}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(probeUrl, { method: 'GET', redirect: 'manual', cache: 'no-store', signal: ctl.signal });
      const status = Number(res && res.status) || 0;
      if (status >= 200 && status < 500) {
        const type = res.headers && res.headers.get ? String(res.headers.get('content-type') || '') : '';
        if (status === 200 && /text\/html/i.test(type)) {
          const sample = await res.text().catch(() => '');
          if (looksLikeWebPage(type, Buffer.from(sample.slice(0, 256))) && /安全风险|风险提示|HIS Proxy/i.test(sample)) {
            probeCache = { at: now(), ok: false, reason: '打开公司内源被安全网关拦截' };
            return { ...probeCache, enabled: true };
          }
        }
        probeCache = { at: now(), ok: true, reason: '' };
        return { ...probeCache, enabled: true };
      }
      probeCache = { at: now(), ok: false, reason: `公司内源服务暂时不可用（HTTP ${status || '异常'}）` };
      return { ...probeCache, enabled: true };
    } catch (error) {
      const code = String((error && error.cause && error.cause.code) || (error && error.code) || '');
      const reason = ctl.signal.aborted
        ? '连接公司内源超时（可能未连公司内网或 VPN）'
        : code === 'ENOTFOUND' || code === 'EAI_AGAIN'
          ? '当前未连上公司内源（请确认已连公司内网或 VPN）'
          : require('../core/net-error-text').netErrorText(`${code} ${error && error.message || ''}`)
            ? '当前未连上公司内源（请确认已连公司内网或 VPN）'
            : `当前连不上公司内源（${code || String(error && error.message || '网络异常').slice(0, 50)}）`;
      probeCache = { at: now(), ok: false, reason };
      return { ...probeCache, enabled: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function state({ force = false } = {}) {
    if (!enabled()) {
      return { ok: true, enabled: false, reachable: false, hasEdge: false, silentAuthReady: false, silentAuthSource: '', canDirectSubmit: false, reason: '当前运行环境未启用内源反馈', newIssueUrl: config?.newIssueUrl || '', issuesUrl: config?.issuesUrl || '' };
    }
    const edgeOk = hasEdge();
    const centerOk = !mockBaseUrl(env) && !hasCustomRunInEdge && require('./w3-login-route').centerEnabled();
    const silent = silentCandidate();
    const probe = await probeReachable({ force });
    const canSubmit = !!(probe.ok && (silent.available || edgeOk || centerOk));
    const reason = !probe.ok ? probe.reason : (!canSubmit ? '本机未找到 Edge 浏览器，且暂无免浏览器凭据，无法免弹窗直提内源 Issue' : '');
    return {
      ok: true,
      enabled: true,
      reachable: !!probe.ok,
      hasEdge: edgeOk,
      silentAuthReady: !!silent.available,
      silentAuthSource: silent.source || '',
      canDirectSubmit: canSubmit,
      reason,
      projectId: config.projectId,
      repoUrl: config.repoUrl,
      issuesUrl: config.issuesUrl,
      newIssueUrl: config.newIssueUrl,
    };
  }

  async function submitOnce({ title, description, labels = [], images = [], fingerprint = '', onProgress = null }) {
    const started = now();
    const fallbackNewIssueUrl = buildNewIssueUrl(config);
    const emitProgress = (stage, extra = null) => {
      if (typeof onProgress === 'function') {
        try { onProgress({ stage, ...(extra || {}) }); } catch { /* 进度回调异常不影响提交 */ }
      }
    };
    if (!enabled()) {
      return { ok: false, code: 'disabled', reason: '当前环境未启用内源 Issue 提交', fallbackNewIssueUrl, tookMs: 0 };
    }
    const mock = mockBaseUrl(env);
    if (mock) {
      if (!hasEdge()) {
        return { ok: false, code: 'no-edge', reason: '本机没有找到 Edge 浏览器', fallbackNewIssueUrl, tookMs: now() - started };
      }
      try {
        // 隔离 E2E 的模拟内源：附图同样走 multipart 上传接口，口径与真实 CodeHub 一致。
        const IMG = require('../core/hub-feedback-images');
        const upLines = [];
        const upFailed = [];
        for (let i = 0; i < images.length; i++) {
          let md = '';
          try {
            const { body, contentType } = IMG.buildMultipart(images[i]);
            const ur = await fetchImpl(`${mock}/uploads`, { method: 'POST', headers: { 'Content-Type': contentType }, body, signal: AbortSignal.timeout(10000) });
            if (ur.ok) md = IMG.uploadMarkdown(await ur.json().catch(() => null), images[i].name);
          } catch { /* 记为失败 */ }
          if (md) upLines.push(md); else upFailed.push(i);
        }
        const mockImages = images.length ? { imagesUploaded: upLines.length, imagesFailed: upFailed } : {};
        description = String(description || '') + IMG.issueImagesSection(upLines, upFailed.length);
        emitProgress('writing');
        const res = await fetchImpl(`${mock}/issues`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, description, labels }),
          signal: AbortSignal.timeout(10000),
        });
        const j = await res.json().catch(() => ({}));
        const tookMs = now() - started;
        const mockIid = Number((j && (j.iid ?? j.id)) || 0);
        if (res.ok && mockIid > 0) return { ok: true, iid: mockIid, webUrl: j.web_url || `${config.issuesUrl}/${mockIid}`, via: 'mock', tookMs, ...mockImages };
        const isServerOrMissingReceipt = res.ok || res.status >= 500;
        return {
          ok: false,
          code: j.code || (isServerOrMissingReceipt ? 'uncertain' : res.status === 403 ? 'forbidden' : res.status === 401 ? 'needs-login' : 'api-error'),
          uncertain: !!(j.uncertain || isServerOrMissingReceipt),
          needsLogin: res.status === 401 || !!j.needsLogin,
          status: res.status,
          reason: j.reason || j.message || (res.ok ? `内源返回已受理（HTTP ${res.status}）但缺少 Issue 编号回执` : `内源接口返回 ${res.status}`),
          fallbackNewIssueUrl,
          tookMs,
        };
      } catch (error) {
        return { ok: false, code: 'uncertain', uncertain: true, reason: String((error && error.message) || '内源连接中断，结果未确认'), fallbackNewIssueUrl, tookMs: now() - started };
      }
    }
    let host = '';
    try { host = new URL(config.origin).host; } catch { host = ''; }
    if (!host || !config.repoUrl) {
      return { ok: false, code: 'bad-config', reason: '缺少内源仓库地址配置', fallbackNewIssueUrl, tookMs: now() - started };
    }

    const reasons = [];
    // 仅在无可用静默凭据或明确零 POST 鉴权失败（fallbackToEdge=true）时无缝回退原有无头 Edge 路径。
    const paused = w3Paused();
    const canTrySilent = !!(silentAuth && !paused && (typeof silentAuth.probeCandidate !== 'function' || silentCandidate().available));
    if (canTrySilent) {
      let direct;
      try {
        direct = await silentAuth.createIssue({
          origin: config.origin,
          projectId: config.projectId,
          title,
          description,
          labels,
          images,
          signal: AbortSignal.timeout(Math.min(25000 + images.length * 15000, totalBudgetMs + images.length * 15000)),
          onProgress: emitProgress,
        });
      } catch (error) {
        // 未捕获异常发生在直连调用内部：保守按 uncertain 处理，不贸然重发。
        const tookMs = now() - started;
        return {
          ok: false,
          code: 'uncertain',
          uncertain: true,
          writePhaseTracked: true,
          writePhaseEntered: true,
          reason: `直连提单发生异常（${String((error && error.message) || error).slice(0, 60)}），无法确认是否已创建`,
          fallbackNewIssueUrl,
          tookMs,
        };
      }
      if (direct && direct.ok && direct.iid) {
        const tookMs = now() - started;
        const webUrl = direct.webUrl || `${config.issuesUrl}/${direct.iid}`;
        logger.info?.(`[openx-issue] 已免浏览器直连提交内源 Issue #${direct.iid}（${direct.via || 'direct'}，${tookMs} ms）`);
        return { ok: true, iid: direct.iid, webUrl, via: direct.via || 'direct', source: direct.source || '', tookMs, readPhaseRetries: 0,
          ...(images.length ? { imagesUploaded: Number(direct.imagesUploaded) || 0, imagesFailed: Array.isArray(direct.imagesFailed) ? direct.imagesFailed : images.map((_, i) => i) } : {}) };
      }
      if (direct && (direct.uncertain || !direct.fallbackToEdge)) {
        const tookMs = now() - started;
        logger.warn?.(`[openx-issue] 免浏览器直连提交未成功（${direct.code || 'api-error'}，uncertain=${!!direct.uncertain}，${tookMs} ms）：${direct.reason || ''}`);
        return {
          ok: false,
          code: direct.code || 'api-error',
          uncertain: !!direct.uncertain,
          needsLogin: !!direct.needsLogin,
          writePhaseTracked: !!direct.writePhaseTracked,
          writePhaseEntered: !!direct.writePhaseEntered,
          status: direct.status || 0,
          reason: direct.reason || '内源接口提交失败',
          fallbackNewIssueUrl,
          tookMs,
          readPhaseRetries: 0,
        };
      }
      if (direct && direct.reason) {
        reasons.push(`免浏览器直连：${direct.reason}`);
        logger.info?.(`[openx-issue] 免浏览器直连未就绪（${direct.code || 'fallback'}），回退无头 Edge：${direct.reason}`);
      }
    }

    const edgeOk = hasEdge();
    const centerOk = !hasCustomRunInEdge && require('./w3-login-route').centerEnabled();
    if (!edgeOk && !centerOk) {
      const reason = reasons.length ? `${reasons.join('；')}；且本机没有找到 Edge 浏览器` : '本机没有找到 Edge 浏览器';
      return { ok: false, code: 'no-edge', reason, fallbackNewIssueUrl, tookMs: now() - started };
    }

    const readyUrl = new RegExp('^https://' + escapeRe(host) + '/', 'i');
    let lastCode = 'needs-login';
    let totalReadPhaseRetries = 0;
    const rawPassOrder = preferredCopyLoginState && !require('./w3-login-route').centerEnabled() ? [true, false] : [false, true];
    const passOrder = edgeOk ? rawPassOrder : rawPassOrder.filter(copyLoginState => copyLoginState === false);

    // 审查 P1-5：带图时页面与总预算按张数加时（每张最多 15 秒），免得上传吃掉建单时间、落进「结果不明」锁 10 分钟。
    const imageExtraMs = (Array.isArray(images) ? images.length : 0) * 15000;
    for (let passIdx = 0; passIdx < passOrder.length; passIdx += 1) {
      const copyLoginState = passOrder[passIdx];
      const hasNextPass = passIdx < passOrder.length - 1;
      const remaining = totalBudgetMs + imageExtraMs - (now() - started);
      if (remaining < MIN_POST_WINDOW_MS + 4000) break;
      const pageMs = Math.min((copyLoginState ? copyPageMs : blankPageMs) + imageExtraMs, remaining);
      const passDeadline = now() + pageMs;
      const readScript = buildLoginCheckScript({ expectedOrigin: config.origin });
      const writeScript = buildPostIssueScript({
        projectId: config.projectId,
        title,
        description,
        labels,
        images,
        guardKey: `${fingerprint || 'x'}_${copyLoginState ? 'c' : 'b'}_${started}`,
        expectedOrigin: config.origin,
        deadlineAt: passDeadline,
      });
      let r;
      try {
        r = await runInEdge({
          url: config.repoUrl,
          readyUrl,
          script: readScript,
          writeScript,
          minWriteWindowMs: MIN_POST_WINDOW_MS,
          accept: v => !!(v && v.stage === 'ready'),
          signal: AbortSignal.timeout(Math.max(4000, remaining)),
          timeoutMs: pageMs,
          loginGraceMs: Math.min(copyLoginState ? 15000 : 25000, Math.max(2000, pageMs - MIN_POST_WINDOW_MS - 2000)),
          pollMs: EDGE_POLL_MS,
          firstPollMs: EDGE_FIRST_POLL_MS,
          allowInteractive: true,
          onStage: stage => emitProgress(stage, { pass: copyLoginState ? 'copy' : 'blank', passIndex: passIdx + 1 }),
          tag: 'hub-edge-openx-issue',
          logger,
          env,
          copyLoginState,
          stopOnEvalFailure: true,
        });
      } catch (error) {
        r = { ok: false, error: String((error && error.message) || error) };
      }
      if (r && Number(r.readPhaseRetries) > 0) totalReadPhaseRetries += Number(r.readPhaseRetries);

      const val = r && r.ok && r.value ? r.value : null;
      if (val && val.stage === 'done') {
        const tookMs = now() - started;
        if (val.ok && val.iid) {
          preferredCopyLoginState = copyLoginState;
          const webUrl = val.webUrl || `${config.issuesUrl}/${val.iid}`;
          logger.info?.(`[openx-issue] 已提交内源 Issue #${val.iid}（${copyLoginState ? '复制 Edge 登录态' : '空白域单点登录'}，${tookMs} ms）`);
          return { ok: true, iid: val.iid, webUrl, via: copyLoginState ? 'edge-copy' : 'edge-blank', tookMs, readPhaseRetries: totalReadPhaseRetries,
            ...(images.length ? { imagesUploaded: Number(val.imagesUploaded) || 0, imagesFailed: Array.isArray(val.imagesFailed) ? val.imagesFailed : images.map((_, i) => i) } : {}) };
        }
        // 已进入提交阶段：若是 401 且还有下一趟登录方式（明确未建单），继续试另一种登录方式；否则立即返回，绝不重跑第二趟。
        if (val.code === 'needs-login' && hasNextPass && !val.uncertain && !r.w3Center) {
          reasons.push(`${copyLoginState ? '复制登录态' : '空白登录'}：` + (val.reason || '内源登录态已过期'));
          lastCode = 'needs-login';
          continue;
        }
        logger.warn?.(`[openx-issue] 提交未成功（${val.code || 'api-error'}，uncertain=${!!val.uncertain}，${tookMs} ms）：${val.reason || ''}`);
        return {
          ok: false,
          code: val.code || 'api-error',
          uncertain: !!val.uncertain,
          needsLogin: !!val.needsLogin,
          status: val.status || 0,
          reason: val.reason || '内源接口提交失败',
          fallbackNewIssueUrl,
          tookMs,
          readPhaseRetries: totalReadPhaseRetries,
        };
      }

      const errText = String((r && r.error) || '打开内源页面超时');
      // 精确写阶段打点（Runtime.addBinding）：
      //       * writePhaseEntered === true：确实已进入 POST 写阶段才中断，100% 判 uncertain（停第二趟、停自动回退）；
      //       * writePhaseEntered === false：中断发生在只读 /user 或登录跳转期间，确定零 POST 发出，安全允许第二趟与自动回退 WeLink；
      const writeTracked = !!(r && r.writePhaseTracked === true);
      const writeEntered = !!(r && r.writePhaseEntered === true);
      const isEvalUncertain = r?.uncertain || writeEntered || (r?.w3Center && r.writePhaseEntered !== false)
        || (!writeTracked && ((r && r.evalInterrupted === true) || ((r == null || r.evalInterrupted === undefined) && UNCERTAIN_EDGE_RE.test(errText))));
      if (isEvalUncertain) {
        const tookMs = now() - started;
        const reason = `提交过程发生中断（${errText.slice(0, 60)}），无法确认内源是否已创建`;
        logger.warn?.(`[openx-issue] 提交结果不明，已停止重试与自动回退（${tookMs} ms，writeTracked=${writeTracked}，writeEntered=${writeEntered}）：${errText}`);
        return {
          ok: false,
          code: 'uncertain',
          uncertain: true,
          writePhaseTracked: writeTracked,
          writePhaseEntered: writeEntered,
          reason,
          fallbackNewIssueUrl,
          tookMs,
          readPhaseRetries: totalReadPhaseRetries,
        };
      }
      if ((r && r.needsLogin) || /页面还没登录好/.test(errText)) {
        lastCode = 'needs-login';
        reasons.push(`${copyLoginState ? '复制登录态' : '空白登录'}：Edge 未能自动登录内源`);
      } else if (/没有找到 Edge/.test(errText)) {
        lastCode = 'no-edge';
        reasons.push(errText);
      } else if (/错误页|网络/.test(errText)) {
        lastCode = 'network';
        reasons.push(errText);
      } else {
        lastCode = /超时/.test(errText) ? 'timeout' : 'edge-error';
        reasons.push(`${copyLoginState ? '复制登录态' : '空白登录'}：${errText.slice(0, 80)}`);
      }
      if (r?.w3Center && !require('./w3-login-route').canFallback(r)) break;
      if (HOPELESS_RE.test(errText)) break;
    }

    const tookMs = now() - started;
    const reason = reasons.join('；') || '未能通过 Edge 登录内源提交 Issue';
    logger.warn?.(`[openx-issue] 没能提交到内源（${lastCode}，${tookMs} ms）：${reason}`);
    return {
      ok: false,
      code: lastCode,
      needsLogin: lastCode === 'needs-login',
      reason,
      fallbackNewIssueUrl,
      tookMs,
      readPhaseRetries: totalReadPhaseRetries,
    };
  }

  // 带防连点去重与 uncertain 10 分钟保护窗口的提交入口。
  // 并发共享同一在途提交时，后续调用者也挂载 onProgress 并收到 deduplicated: true，避免外层统计重复计数或丢失进度。
  async function submit({ title, description, labels = [], images = [], fingerprint = '', forceRetryAfterUncertain = false, onProgress = null } = {}) {
    pruneRecent();
    const key = String(fingerprint || '').trim();
    if (key) {
      const hit = recentSubmits.get(key);
      if (hit) {
        if (hit.promise) {
          if (typeof onProgress === 'function' && hit.listeners) hit.listeners.add(onProgress);
          return hit.promise.then(res => ({ ...res, deduplicated: true }));
        }
        if (hit.result && hit.result.ok && now() - hit.at <= DEDUPE_TTL_MS) {
          return { ...hit.result, deduplicated: true };
        }
        if (hit.result && hit.result.uncertain && !forceRetryAfterUncertain && now() - hit.at <= UNCERTAIN_HOLD_MS) {
          return { ...hit.result, deduplicated: true, heldAfterUncertain: true };
        }
      }
    }
    const listeners = new Set();
    if (typeof onProgress === 'function') listeners.add(onProgress);
    const fanoutProgress = p => {
      for (const fn of listeners) {
        try { fn(p); } catch { /* 进度回调异常不影响提交 */ }
      }
    };
    const entry = { at: now(), promise: null, result: null, listeners };
    const p = submitOnce({ title, description, labels, images: Array.isArray(images) ? images.slice(0, 3) : [], fingerprint: key, onProgress: fanoutProgress }).then(res => {
      entry.promise = null;
      entry.listeners.clear();
      entry.result = res;
      entry.at = now();
      if (!res.ok && !res.uncertain && key) recentSubmits.delete(key);
      return res;
    }, err => {
      entry.promise = null;
      entry.listeners.clear();
      if (key) recentSubmits.delete(key);
      throw err;
    });
    entry.promise = p;
    if (key) recentSubmits.set(key, entry);
    return p;
  }

  // 免无头浏览器只读查询「我的反馈」Issue 进展与最新维护者回复（绝不拉起 Edge）。
  async function queryIssuesProgress({ iids = [], includeLatestNote = true, signal = null } = {}) {
    if (!enabled() || !silentAuth || w3Paused()) {
      return { ok: false, noAuth: true, items: {}, tookMs: 0 };
    }
    return silentAuth.queryIssuesProgress({
      origin: config.origin,
      projectId: config.projectId,
      iids,
      includeLatestNote,
      signal,
    });
  }

  async function listMyIssues({ state: issueState = 'all', limit = 20, signal = null } = {}) {
    if (!enabled() || !silentAuth || w3Paused()) {
      return { ok: false, noAuth: true, items: [], tookMs: 0 };
    }
    return silentAuth.listMyIssues({
      origin: config.origin,
      projectId: config.projectId,
      state: issueState,
      limit,
      signal,
    });
  }

  return {
    state,
    probeReachable,
    submit,
    queryIssuesProgress,
    listMyIssues,
    getConfig: () => config,
    buildNewIssueUrl: () => buildNewIssueUrl(config),
    _resetCache: () => { probeCache = null; edgeCache = null; preferredCopyLoginState = true; recentSubmits.clear(); silentAuth?.resetAll?.(); },
  };
}

module.exports = {
  createOpenxIssueSubmitter,
  buildLoginCheckScript,
  buildPostIssueScript,
  buildCreateIssueScript,
  buildNewIssueUrl,
  issueSubmitEnabled,
  PROBE_TIMEOUT_MS,
  DEDUPE_TTL_MS,
  UNCERTAIN_HOLD_MS,
  UNCERTAIN_EDGE_RE,
};
