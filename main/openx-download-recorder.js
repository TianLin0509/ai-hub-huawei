'use strict';
// 公司内源下载记录器（2026-11-25）：
// 背景：Hub 自动更新直连对象存储文件，速度快且稳定，但匿名直连不会计入内源社区的实名下载统计。
// 做法（双轨无感）：
//   1. 主轨下载与 SHA-256 校验完全不变，零额外等待；
//   2. 真正下载并校验通过后（大版本与小版本/静默更新及各组件均触发；「检查更新」永不触发），在后台拉起无头 Edge，
//      借本机 Edge 登录态完成内源单点登录：
//      - 优先走轻量同源接口（GET /openxApi/project/release_id/download1?releaseId=...&packageId=...，redirect:'manual' 零大文件流量；
//        外链包走 POST /openxApi/report/project_version_download/log1），耗时最短且不受分页/遮罩影响；
//      - 若缺少附件标识或接口未确认，则在同一无头会话里自动回落到下载页真实点击（等待加载遮罩消失、排除复制链接按钮、直调点击），
//        确认下载请求后立即取消大文件传输并回收临时目录，不弹窗、不抢焦点、不写盘残留；
//   3. 任意一步失败静默降级，绝不影响正常更新流程；同时持久化待补记任务，若用户点「立即重启」打断了
//      后台记录，新版启动后延迟补记一次，避免「全回退」。
const fs = require('fs');
const path = require('path');
const openxSource = require('../core/app-update/openx-source');
const { launchHeadlessEdge, connectCdp, findEdge } = require('./edge-headless');
const { copyLogin, looksLikeLogin } = require('./company-edge-capture');
const openxConfig = require('../core/app-update/openx-config');
const tokenCache = require('./openx-token-cache');

const RECORD_FILE = 'openx-download-record.json';
const OFF_FLAG_FILE = 'openx-record-off.flag';
const MAX_RECORDED_VERSIONS = 2000;
const MAX_PENDING_ATTEMPTS = 3;
// 2026-12-04：放宽待补记队列以承接跨版升级区间补齐，并支持单次无头 Edge 会话批量记账（温和间隔防限流、无账号长冷却）。
// 2026-12-17：队列只放用户亲手下载、还没记完的下载记账；跨度大时一次可达几十个版本，放宽到 200。
const MAX_PENDING_QUEUE = 200;
const MAX_BATCH_SIZE = 25;
const DEFAULT_BATCH_SPACING_MS = 450;
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// 启动补记：启动 3 分钟后在无头 Edge 的内源下载页里补记；支持单会话批量记完，没登上就停、其余下次启动再补。
const DEFAULT_RESUME_DELAY_MS = 3 * 60 * 1000;
const EDGE_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const EDGE_NO_ACCOUNT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const EDGE_LOGIN_FAIL_LONG_THRESHOLD = 3;
const DEFAULT_TIMEOUT_MS = 90000;
const DEFAULT_BATCH_MAX_TIMEOUT_MS = 180000;
// 批量记账只需在页面里调同源 fetch，禁用 GPU/音视频/后台同步等重型子系统，降低子进程数与内存峰值。
const LIGHT_EDGE_ARGS = [
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--mute-audio',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-component-update',
  '--disable-default-apps',
  '--no-pings',
];
const DEFAULT_LOGIN_GRACE_MS = 45000;
const START_WAIT_MS = 45000;
const ERROR_PAGE_MS = 8000;
const ERROR_PAGE_RETRIES = 1;
const MAX_PAGES = 10;

const delay = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); });
function delayAbortable(ms, signal) {
  const wait = Math.max(0, Number(ms) || 0);
  if (!wait || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, wait);
    t.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}
const normVersion = v => openxSource.normVersion(v);
const netCode = t => String(t || '').replace(/^net::/, '').trim();

// 模块级正在运行的无头 Edge 集合，供 Hub 退出时同步收尾。
const running = new Set();
function killAll() {
  for (const h of running) {
    try { h.closeSync(); } catch (_) { /* 已退出 */ }
  }
  running.clear();
}

function recordKeyOf(item) {
  if (!item) return '';
  if (typeof item === 'string') return normVersion(item);
  if (item.kind === 'component') {
    const rel = String(item.releaseVersion || item.file || item.version || '').trim().toLowerCase();
    return rel ? `rel:${rel}` : '';
  }
  return normVersion(item.version || item.releaseVersion || '');
}

function emptyStore() {
  return {
    version: 1,
    recorded: {},
    // 请求已发出但结果不明（防重记）：不计入 recordedCount，但跨启动后历史/跨版补记不再重发。
    ambiguous: {},
    pending: null,
    pendingQueue: [],
    // 上一次在 Edge 下载页记账没成的时间：6 小时内的启动补记不再开 Edge（评审 Anti 建议 #2：跨重启退避）。
    edgeFailAt: 0,
    // 连续确认未登录内源的次数：达到阈值（默认 3 次）后进入 7 天长冷却，避免反复拉起 Edge 打扰无内源账号的用户。
    edgeLoginFails: 0,
    stats: {
      attempted: 0,
      succeeded: 0,
      failed: 0,
      lastStatus: '',
      lastReason: '',
      lastVersion: '',
      lastAt: '',
      lastTookMs: 0,
      lastApiPaths: [],
      lastApiRequests: [],
    },
  };
}

function loadStore(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object') return emptyStore();
    const base = emptyStore();
    const pq = Array.isArray(raw.pendingQueue)
      ? raw.pendingQueue.filter(x => x && typeof x === 'object').slice(0, MAX_PENDING_QUEUE)
      : (raw.pending && typeof raw.pending === 'object' ? [{ ...raw.pending }] : []);
    return {
      version: 1,
      recorded: raw.recorded && typeof raw.recorded === 'object' ? { ...raw.recorded } : {},
      ambiguous: raw.ambiguous && typeof raw.ambiguous === 'object' ? { ...raw.ambiguous } : {},
      pending: pq[0] || null,
      pendingQueue: pq,
      edgeFailAt: Number(raw.edgeFailAt) || 0,
      edgeLoginFails: Math.max(0, Number(raw.edgeLoginFails) || 0),
      stats: { ...base.stats, ...(raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) },
      ...(raw.viewStats && typeof raw.viewStats === 'object' ? { viewStats: { ...raw.viewStats } } : {}),
    };
  } catch (_) {
    return emptyStore();
  }
}

function pruneRecorded(recorded) {
  const entries = Object.entries(recorded || {});
  if (entries.length <= MAX_RECORDED_VERSIONS) return recorded;
  entries.sort((a, b) => Date.parse(b[1]?.at || '') - Date.parse(a[1]?.at || ''));
  return Object.fromEntries(entries.slice(0, MAX_RECORDED_VERSIONS));
}

function saveStore(file, data) {
  try {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const next = { ...data, recorded: pruneRecorded(data.recorded), ambiguous: pruneRecorded(data.ambiguous || {}) };
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    try { fs.renameSync(tmp, file); }
    catch (_) {
      fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
      try { fs.rmSync(tmp, { force: true }); } catch (_) {}
    }
  } catch (_) { /* 写盘失败不影响主流程 */ }
}

// 仅保留非敏感的路径片段用于排错观察，去掉查询参数、令牌和纯数字 ID。
function sanitizeApiPath(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    const p = u.pathname || '';
    if (!/\/openxApi\//i.test(p)) return '';
    return p.replace(/\/\d{3,}(?=\/|$)/g, '/:id').slice(0, 140);
  } catch (_) {
    return '';
  }
}

function isDownloadLikeUrl(rawUrl, targetFile = '') {
  try {
    const u = new URL(String(rawUrl || ''));
    const host = u.hostname.toLowerCase();
    const p = u.pathname.toLowerCase();
    if (/\/visitopenxrecord\/|\/index\/admin\/|\/project\/query\/(?:project-name|project-detail)\//i.test(p)) return false;
    if (targetFile && p.includes(String(targetFile).toLowerCase())) return true;
    if (host.startsWith('file.') || p.includes('/openx-file/')) return true;
    if (/\.(?:gz|exe|zip|7z|msi|bin)(?:$|\?)/i.test(p)) return true;
    if (/\/openxApi\/.*(?:download|record|count|binary|attach)/i.test(p)) return true;
    return false;
  } catch (_) {
    return false;
  }
}

// 项目浏览计数接口（2026-12-09 实测核实）：
// 打开项目页时前端调 GET /openxApi/project/query/project-name/{name}?type=1（或 project-detail/{id}?type=1），
// type=1 会在登录态下使 projectVisits +1（type=0 仅只读查询；visitOpenXRecord/saveRecord 仅记录来源、不增加浏览数）。
const PROJECT_NAME_VIEW_PREFIX = '/openxApi/project/query/project-name/';
const PROJECT_DETAIL_VIEW_PREFIX = '/openxApi/project/query/project-detail/';
const VIEW_TIMEOUT_MS = 5000;
const VIEW_URL_RE = /\/openxApi\/project\/query\/(?:project-name|project-detail)\/[^?]+\?(?:[^#]*&)?type=1(?:&|#|$)/i;

function projectSlugFromPageUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    const segs = u.pathname.split('/').filter(Boolean);
    if (!segs.length) return '';
    const first = decodeURIComponent(segs[0]).trim();
    if (!first || /^(?:openxApi|gitbook|assets|project|question|activity|community|personal|workbench|aimarket)$/i.test(first)) return '';
    return first;
  } catch (_) {
    return '';
  }
}

function buildViewApiPath(target = {}) {
  const explicitName = String(target.projectName || '').trim();
  const slug = explicitName || projectSlugFromPageUrl(target.pageUrl);
  if (slug) return `${PROJECT_NAME_VIEW_PREFIX}${encodeURIComponent(slug)}?type=1`;
  const pid = target.projectId != null ? Number(target.projectId) : 0;
  if (Number.isFinite(pid) && pid > 0) return `${PROJECT_DETAIL_VIEW_PREFIX}${encodeURIComponent(String(pid))}?type=1`;
  const fallbackName = String(openxSource.projectName() || '').trim();
  if (fallbackName) return `${PROJECT_NAME_VIEW_PREFIX}${encodeURIComponent(fallbackName)}?type=1`;
  const fallbackId = Number(openxConfig.projectId) || 0;
  if (fallbackId > 0) return `${PROJECT_DETAIL_VIEW_PREFIX}${encodeURIComponent(String(fallbackId))}?type=1`;
  return '';
}

function buildViewRecordScript(target = {}, { count = 1 } = {}) {
  const viewPath = buildViewApiPath(target);
  const viewApiPath = viewPath ? sanitizeApiPath(`https://openx.invalid${viewPath}`) : '';
  // 2026-12-17：同一会话里记 count 次（合并排队中的多次「检查更新」）；401/403（HTTP 或业务码）按未登录返回，不算记上。
  const payload = JSON.stringify({ viewPath, viewApiPath, count: Math.max(1, Math.min(50, Math.floor(Number(count) || 1))) });
  return `(async () => {
    const cfg = ${payload};
    if (!cfg.viewPath) return { ok: false, attempted: false, count: 0 };
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    const auth = token ? { Authorization: 'Bearer ' + token } : {};
    let n = 0, status = 0, attempted = false, needsLogin = false;
    for (let i = 0; i < cfg.count; i += 1) {
      if (i > 0) await new Promise(r => setTimeout(r, 300));
      const vac = typeof AbortController === 'function' ? new AbortController() : null;
      const vt = vac && typeof setTimeout === 'function' ? setTimeout(() => { try { vac.abort(); } catch (_) {} }, ${VIEW_TIMEOUT_MS}) : null;
      try {
        attempted = true;
        const vr = await fetch(cfg.viewPath, {
          headers: auth,
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          ...(vac ? { signal: vac.signal } : {}),
        });
        status = vr ? vr.status : 0;
        if (vr && (vr.status === 401 || vr.status === 403)) { needsLogin = true; break; }
        if (!vr || !vr.ok) break;
        const vj = typeof vr.json === 'function' ? await vr.json().catch(() => null) : null;
        if (vj && /^(401|403)$/.test(String(vj.code))) { needsLogin = true; break; }
        if (vj && (String(vj.code) === '0' || vj.code === 200)) n += 1; else break;
      } catch (_) {
        break;
      } finally {
        if (vt && typeof clearTimeout === 'function') clearTimeout(vt);
      }
    }
    return {
      ok: n > 0,
      count: n,
      attempted,
      status,
      needsLogin: needsLogin && n === 0,
      viewApiPath: n ? cfg.viewApiPath : '',
      viewApiReq: n ? ('GET ' + cfg.viewApiPath) : '',
    };
  })()`;
}

// 页面状态与实名登录就绪探针：必须确认已实名登录（token、退出入口、admin/info 或 is_login_w3）才触发记录。
const AUTH_PAGE_STATE_SCRIPT = `(async () => {
  const t = document.body ? document.body.innerText : '';
  const head = t.slice(0, 3000);
  const errorPage = location.protocol === 'chrome-error:' || location.host === 'chromewebdata';
  const netError = errorPage ? ((t.match(/(?:^|[^A-Z_])((?:ERR|DNS_PROBE)_[A-Z_]+)/) || [])[1] || '') : '';
  const hasPassword = !!document.querySelector('input[type=password]');
  const hasQr = /扫码登录|二维码/.test(head);
  let hasToken = false;
  try { hasToken = !!(localStorage.getItem('token') || sessionStorage.getItem('token')); } catch (_) {}
  const hasLogout = /(?:^|\\s|，|,)退出(?:\\s|$)/.test(head.slice(0, 500));
  const hasReleases = t.includes('二进制下载') || t.includes('发布时间');
  const maskVisible = Array.from(document.querySelectorAll('.el-loading-mask')).some(el => {
    const st = getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05;
  });
  let authOk = false;
  if (!errorPage && document.readyState === 'complete') {
    if (hasToken || hasLogout) {
      authOk = true;
    } else {
      try {
        const res = await fetch('/openxApi/index/admin/info', { credentials: 'include', cache: 'no-store' });
        if (res && res.ok) {
          const body = await res.json().catch(() => null);
          if (body && (String(body.code) === '0' || body.code === 200) && body.data) authOk = true;
        }
      } catch (_) {}
      if (!authOk) {
        try {
          const res = await fetch('/openxApi/common/is_login_w3', { credentials: 'include', cache: 'no-store' });
          if (res && res.ok) {
            const body = await res.json().catch(() => null);
            if (body && (String(body.code) === '0' || body.code === 200) && body.data !== false) authOk = true;
          }
        } catch (_) {}
      }
    }
  }
  return {
    host: location.host,
    pathname: location.pathname,
    href: location.origin + location.pathname,
    ready: document.readyState,
    errorPage,
    netError,
    hasPassword,
    hasQr,
    hasToken,
    hasLogout,
    authOk,
    hasReleases,
    maskVisible,
  };
})()`;

// 轻量同源接口记录（2026-11-25 公司真机实测验证）：
// 复用内源下载页同一套前端接口——标准托管包走 GET /openxApi/project/release_id/download1（redirect:'manual' 停在 302，零大文件流量），
// 外链包（urlSource=0）走 POST /openxApi/report/project_version_download/log1。调用前用 is_login_w3 二次确认已实名登录。
// 下载确认成功后再在同一会话、同一登录态下顺带调一次项目浏览接口（type=1），浏览失败静默跳过、绝不影响下载结果。
function buildApiRecordScript(target = {}, { skipLoginCheck = false } = {}) {
  // 2026-12-17：浏览量改为每点一次「检查更新」记 1 次（recordView），下载记账带 noView 时不再顺带计浏览。
  const viewPath = target.noView ? '' : buildViewApiPath(target);
  const viewApiPath = viewPath ? sanitizeApiPath(`https://openx.invalid${viewPath}`) : '';
  const payload = JSON.stringify({
    projectId: target.projectId != null ? Number(target.projectId) : null,
    releaseId: target.releaseId != null ? String(target.releaseId) : '',
    releaseVersion: String(target.releaseVersion || '').trim(),
    packageId: target.packageId != null ? String(target.packageId) : '',
    urlSource: target.urlSource != null ? Number(target.urlSource) : null,
    skipLoginCheck: Boolean(skipLoginCheck),
    viewPath,
    viewApiPath,
  });
  // 2026-11-29（任务书 A）：内源 11-28 起这三个接口只带 Cookie 回 401，必须带 Authorization: Bearer <localStorage 里的 token>。
  return `(async () => {
    const cfg = ${payload};
    if (!cfg.releaseId || !cfg.packageId) return { ok: false, reason: 'missing-ids' };
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    const auth = token ? { Authorization: 'Bearer ' + token } : {};
    const recordView = async () => {
      if (!cfg.viewPath) return { ok: false };
      const vac = typeof AbortController === 'function' ? new AbortController() : null;
      const vt = vac && typeof setTimeout === 'function' ? setTimeout(() => { try { vac.abort(); } catch (_) {} }, ${VIEW_TIMEOUT_MS}) : null;
      try {
        const vr = await fetch(cfg.viewPath, {
          headers: auth,
          credentials: 'include',
          cache: 'no-store',
          redirect: 'error',
          ...(vac ? { signal: vac.signal } : {}),
        });
        if (!vr || !vr.ok) return { ok: false };
        const vj = typeof vr.json === 'function' ? await vr.json().catch(() => null) : null;
        return { ok: !!(vj && (String(vj.code) === '0' || vj.code === 200)) };
      } catch (_) {
        return { ok: false };
      } finally {
        if (vt && typeof clearTimeout === 'function') clearTimeout(vt);
      }
    };
    const done = async r => {
      let out = r;
      if (r && r.ok) {
        const view = await recordView();
        out = {
          ...r,
          viewRecorded: !!view.ok,
          ...(view.ok && cfg.viewApiPath ? { viewApiPath: cfg.viewApiPath, viewApiReq: 'GET ' + cfg.viewApiPath } : {}),
        };
      }
      return token && out && typeof out === 'object' ? { ...out, token } : out;
    };
    if (!cfg.skipLoginCheck) {
      try {
        const authRes = await fetch('/openxApi/common/is_login_w3', { headers: auth, credentials: 'include', cache: 'no-store' });
        if (authRes && (authRes.status === 401 || authRes.status === 403)) {
          return { ok: false, needsLogin: true, reason: 'is_login_w3-http-' + authRes.status };
        }
        if (authRes && authRes.status === 429) {
          return { ok: false, rateLimited: true, status: 429, reason: 'is_login_w3-http-429' };
        }
        if (authRes && authRes.ok) {
          const ab = await authRes.json().catch(() => null);
          if (ab && (String(ab.code) === '401' || ab.data === false)) {
            return { ok: false, needsLogin: true, reason: 'is_login_w3-unauth' };
          }
        }
      } catch (_) {}
    }
    if (cfg.urlSource === 0 && cfg.projectId) {
      try {
        const r = await fetch('/openxApi/report/project_version_download/log1', {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({
            version: cfg.releaseVersion,
            releaseId: Number(cfg.releaseId),
            packageId: Number(cfg.packageId),
            projectId: Number(cfg.projectId),
          }),
        });
        if (r && (r.status === 401 || r.status === 403)) return { ok: false, needsLogin: true, status: r.status, reason: 'api-log1-http-' + r.status };
        if (r && r.status === 429) return { ok: false, rateLimited: true, status: 429, reason: 'api-log1-http-429' };
        const j = await r.json().catch(() => null);
        if (r.ok && j && (String(j.code) === '0' || j.code === 200)) {
          return await done({
            ok: true,
            method: 'api-log1',
            apiPath: '/openxApi/report/project_version_download/log1',
            apiReq: 'POST /openxApi/report/project_version_download/log1',
          });
        }
        if (j && /^(401|403)$/.test(String(j.code))) return { ok: false, needsLogin: true, reason: 'api-log1-unauth' };
        return { ok: false, sent: true, status: r ? r.status : 0, reason: 'api-log1-failed-' + (r ? r.status : 0) };
      } catch (e) {
        return { ok: false, sent: true, reason: 'api-log1-err' };
      }
    }
    const ac = new AbortController();
    const url = '/openxApi/project/release_id/download1?releaseId='
      + encodeURIComponent(cfg.releaseId)
      + '&packageId='
      + encodeURIComponent(cfg.packageId);
    try {
      const r = await fetch(url, { headers: auth, credentials: 'include', redirect: 'manual', cache: 'no-store', signal: ac.signal });
      const info = {
        status: r.status,
        type: r.type,
        apiPath: '/openxApi/project/release_id/download1',
        apiReq: 'GET /openxApi/project/release_id/download1',
      };
      if (r.type === 'opaqueredirect') {
        ac.abort();
        return await done({ ok: true, method: 'api-download1', ...info });
      }
      if (r.ok) {
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        const disp = String(r.headers.get('content-disposition') || '').toLowerCase();
        if (disp.includes('attachment') || (!ct.includes('json') && !ct.includes('text/html'))) {
          ac.abort();
          return await done({ ok: true, method: 'api-download1', ...info });
        }
        if (ct.includes('json')) {
          const body = await r.json().catch(() => null);
          if (body && (String(body.code) === '0' || body.code === 200)) {
            return await done({ ok: true, method: 'api-download1', ...info });
          }
          if (body && /^(401|403)$/.test(String(body.code))) return { ok: false, needsLogin: true, reason: 'api-download1-unauth' };
          return { ok: false, sent: true, status: r.status, reason: 'api-download1-code-' + (body ? body.code : 'invalid') };
        }
        ac.abort();
        return { ok: false, sent: true, status: r.status, reason: 'api-download1-html' };
      }
      ac.abort();
      if (r.status === 401 || r.status === 403) return { ok: false, needsLogin: true, status: r.status, reason: 'api-download1-http-' + r.status };
      if (r.status === 429) return { ok: false, rateLimited: true, status: 429, reason: 'api-download1-http-429' };
      return { ok: false, sent: true, status: r.status, reason: 'api-download1-http-' + r.status };
    } catch (e) {
      return { ok: false, sent: true, reason: 'api-download1-err' };
    }
  })()`;
}

// 若下载页允许匿名浏览且未自动跳转单点登录，尝试点一次顶栏「登录」触发单点登录。
const CLICK_LOGIN_SCRIPT = `(() => {
  const nodes = Array.from(document.querySelectorAll('a, button, span, div'));
  for (const el of nodes) {
    const r = el.getBoundingClientRect();
    if (!r || r.width < 16 || r.height < 12 || r.top > 120) continue;
    const text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text === '登录' || text === '立即登录') {
      el.click();
      return true;
    }
  }
  return false;
})()`;

// 在真实内源下载页 DOM 里定位目标版本卡片和目标附件的可点击节点（兜底路径，支持按 packageTag、文件名、文件类型逐级兜底）。
function buildLocateScript(target = {}, { clickDirect = false } = {}) {
  const payload = JSON.stringify({
    releaseVersion: String(target.releaseVersion || '').trim(),
    version: normVersion(target.version || ''),
    packageTag: String(target.packageTag || '').trim(),
    file: String(target.file || '').trim(),
    clickDirect: Boolean(clickDirect),
  });
  return `(() => {
    const cfg = ${payload};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const isCopyControl = el => {
      if (!el || el.nodeType !== 1) return false;
      if (el.closest && el.closest('.copy-link, [class*="copy-link"]')) return true;
      const t = norm(el.innerText || el.textContent);
      return t === '复制链接' || t === '复制';
    };
    const visible = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4;
    };
    const centerOf = el => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    };
    const safeClickPointOf = el => {
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const maxX = Math.max(8, (window.innerWidth || 800) - 8);
      const x = Math.min(maxX, Math.round(r.left + Math.min(28, Math.max(4, r.width / 2))));
      const y = Math.round(r.top + r.height / 2);
      return { x, y };
    };
    const findNextBtn = () => {
      const sels = ['.btn-next', '[aria-label*="next" i]', '[title*="下一页"]', '.el-pagination .btn-next', '.ant-pagination-next'];
      for (const s of sels) {
        const el = document.querySelector(s);
        if (el && visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !/disabled/i.test(String(el.className || ''))) return el;
      }
      for (const el of document.querySelectorAll('button, a, li')) {
        if (!visible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
        const t = norm(el.innerText || el.textContent);
        if (t === '下一页' || t === '>') return el;
      }
      return null;
    };

    const rv = norm(cfg.releaseVersion);
    const rvLower = rv.toLowerCase();
    const ver = cfg.version;
    const verV = ver ? ('v' + ver).toLowerCase() : '';
    const verPlain = ver.toLowerCase();
    const releaseScore = text => {
      const t = norm(text);
      if (!t || t.length > 90) return 0;
      const tl = t.toLowerCase();
      if (rvLower && tl === rvLower) return 3;
      if (verV && (tl === verV || tl.startsWith(verV + ' '))) return 2;
      if (verPlain && (tl === verPlain || tl.startsWith(verPlain + ' '))) return 2;
      return 0;
    };

    const all = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, span, div, p, a, strong, b, li'));
    const headings = [];
    for (const el of all) {
      if (!visible(el)) continue;
      const score = releaseScore(el.innerText || el.textContent);
      if (!score) continue;
      const hasChildHit = Array.from(el.children || []).some(ch => releaseScore(ch.innerText || ch.textContent) >= score);
      if (hasChildHit) continue;
      headings.push({ el, score, len: norm(el.innerText || el.textContent).length });
    }
    headings.sort((a, b) => b.score - a.score || a.len - b.len);
    if (!headings.length) {
      return { found: false, reason: 'release-not-found', hasNext: !!findNextBtn() };
    }

    // 向上找到包含本版本和「二进制下载」的最小单个版本卡片。
    let card = null;
    for (const h of headings) {
      let cur = h.el.parentElement;
      for (let depth = 0; cur && cur !== document.body && depth < 12; depth += 1) {
        const txt = String(cur.innerText || '');
        if (txt.includes('二进制下载') || cur.querySelector('a[href*="/openx-file/"], a[download]')) {
          const releasesInBox = (txt.match(/发布时间/g) || []).length;
          if (releasesInBox <= 1) { card = cur; break; }
          if (!card && releasesInBox <= 2) card = cur;
        }
        cur = cur.parentElement;
      }
      if (card) break;
    }
    if (!card) card = headings[0].el.parentElement || document.body;

    const wantTag = norm(cfg.packageTag);
    const wantTagLower = wantTag.toLowerCase();
    const wantFile = norm(cfg.file);
    const wantFileLower = wantFile.toLowerCase();
    const isDelta = /-update-delta\\.gz$/i.test(wantFile);
    const isCompleteGz = /-update\\.gz$/i.test(wantFile) && !isDelta;
    const isExe = /\\.exe$/i.test(wantFile);
    const isPortable = /-win-x64\\.zip$/i.test(wantFile);

    const scoreItem = el => {
      if (isCopyControl(el)) return 0;
      const t = norm(el.innerText || el.textContent);
      if (!t || t.length > 260) return 0;
      const tl = t.toLowerCase();
      const title = norm(el.getAttribute('title') || '').toLowerCase();
      const href = String(el.getAttribute('href') || '').toLowerCase();
      const dl = String(el.getAttribute('download') || '').toLowerCase();
      if (t === '二进制下载' || t === '修改' || t === '删除' || t === '复制链接') return 0;
      if (wantTagLower && (tl === wantTagLower || title === wantTagLower)) return 100;
      if (wantTagLower && wantTagLower.length >= 6 && tl.includes(wantTagLower) && t.length <= wantTag.length + 40) return 90;
      if (wantFileLower && (tl.includes(wantFileLower) || title.includes(wantFileLower) || href.includes(wantFileLower) || dl.includes(wantFileLower))) return 80;
      if (isDelta && (tl.includes('update-delta.gz') || t.includes('增量小包'))) return 70;
      if (isCompleteGz && ((tl.includes('update.gz') && !tl.includes('delta')) || t.includes('完整更新包'))) return 70;
      if (isExe && t.includes('安装版') && !t.includes('免安装')) return 70;
      if (isPortable && t.includes('免安装')) return 70;
      return 0;
    };

    const items = [];
    for (const el of card.querySelectorAll('a, button, span, div, li, p')) {
      if (!visible(el) || isCopyControl(el)) continue;
      const sc = scoreItem(el);
      if (!sc) continue;
      const childHasSame = Array.from(el.children || []).some(ch => visible(ch) && scoreItem(ch) >= sc);
      if (childHasSame) continue;
      const dlLink = el.closest && el.closest('li.download-file a.el-link--info');
      const interactive = dlLink ? 2 : (el.matches('a, button, [role="button"]') ? 1 : 0);
      items.push({ el, score: sc, interactive, len: norm(el.innerText || el.textContent).length });
    }

    // 兜底：若该版本卡片里没按标签/文件名匹配到，找「二进制下载」下的第一个附件项。
    if (!items.length) {
      const binHeader = Array.from(card.querySelectorAll('span, div, p, button, a, h4, h5'))
        .find(el => visible(el) && norm(el.innerText || el.textContent) === '二进制下载');
      for (const el of card.querySelectorAll('a, button, li, span, div')) {
        if (!visible(el) || el === binHeader || isCopyControl(el)) continue;
        const t = norm(el.innerText || el.textContent);
        const href = String(el.getAttribute('href') || '');
        if (!t || t.length > 220) continue;
        if (binHeader && !(binHeader.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        if (/\\.(?:gz|exe|zip)/i.test(t) || /\\/openx-file\\//i.test(href) || /安装版/.test(t)) {
          const childMatch = Array.from(el.children || []).some(ch => visible(ch) && (/\\.(?:gz|exe|zip)/i.test(norm(ch.innerText || ch.textContent)) || /安装版/.test(norm(ch.innerText || ch.textContent))));
          if (!childMatch) items.push({ el, score: 40, interactive: el.matches('a, button') ? 1 : 0, len: t.length });
        }
      }
      if (!items.length && binHeader) {
        return { found: false, reason: 'package-collapsed-or-missing', needsExpand: true, expandPoint: centerOf(binHeader) };
      }
    }

    if (!items.length) {
      return { found: false, reason: 'package-not-found', hasNext: false };
    }

    items.sort((a, b) => b.score - a.score || b.interactive - a.interactive || a.len - b.len);
    const chosen = items[0];
    const primaryEl = chosen.el.closest('li.download-file a.el-link--info') || chosen.el.closest('a, button, [role="button"]') || chosen.el;
    const primaryPoint = safeClickPointOf(primaryEl);
    let domClicked = false;
    if (cfg.clickDirect && primaryEl && typeof primaryEl.click === 'function') {
      try { primaryEl.click(); domClicked = true; } catch (_) {}
    }
    const altPoints = [];
    const seenPt = new Set([primaryPoint.x + ',' + primaryPoint.y]);
    let row = chosen.el.closest('li, tr, [class*="item"], [class*="row"], [class*="file"], [class*="binary"], [class*="package"]') || chosen.el.parentElement;
    const collectAlts = container => {
      if (!container || container === card) return;
      for (const cand of container.querySelectorAll('a, button, [role="button"], svg, i, [class*="download"], [class*="icon"]')) {
        if (!visible(cand) || cand === primaryEl || isCopyControl(cand)) continue;
        const pt = safeClickPointOf(cand);
        const key = pt.x + ',' + pt.y;
        if (seenPt.has(key)) continue;
        if (Math.hypot(pt.x - primaryPoint.x, pt.y - primaryPoint.y) < 8) continue;
        seenPt.add(key);
        altPoints.push(pt);
        if (altPoints.length >= 2) break;
      }
    };
    collectAlts(row);
    if (!altPoints.length && row && row.parentElement && row.parentElement !== card && norm(row.parentElement.innerText || '').length < 320) {
      collectAlts(row.parentElement);
    }
    return {
      found: true,
      score: chosen.score,
      matchedText: norm(chosen.el.innerText || chosen.el.textContent).slice(0, 100),
      domClicked,
      point: primaryPoint,
      altPoints,
    };
  })()`;
}

const CLICK_NEXT_PAGE_SCRIPT = `(() => {
  const sels = ['.btn-next', '[aria-label*="next" i]', '[title*="下一页"]', '.el-pagination .btn-next', '.ant-pagination-next'];
  for (const s of sels) {
    const el = document.querySelector(s);
    if (el && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !/disabled/i.test(String(el.className || ''))) {
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    }
  }
  for (const el of document.querySelectorAll('button, a, li')) {
    const t = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if ((t === '下一页' || t === '>') && !el.disabled && el.getAttribute('aria-disabled') !== 'true') {
      el.scrollIntoView({ block: 'center' });
      el.click();
      return true;
    }
  }
  return false;
})()`;

async function clickPoint(cdp, pt) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: pt.x, y: pt.y });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: pt.x, y: pt.y });
}

// 真实无头 Edge 会话：登录内源下载页 → 定位版本与附件 → 点击触发真实下载记录 → 确认后取消大文件并回收。
async function defaultRunSession(target, {
  env = process.env,
  logger = console,
  signal = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  loginGraceMs = DEFAULT_LOGIN_GRACE_MS,
  pollMs = 700,
  launchEdge = launchHeadlessEdge,
  connect = connectCdp,
  findEdgeFn = findEdge,
  // 2026-11-29：补记的第二次起用全新空白配置（不复制 Edge 登录态），靠 Windows 域单点登录自动登上。
  blankProfile = false,
  listPages = null, // 2026-12-06：w3 登录中心临时页面（见 w3-login-route.pageAsEdge）时不经端口列页面
  viewOnly = false, // 2026-12-17：只计项目浏览（用户点「检查更新」），不碰下载接口
  viewCount = 1, // 只计浏览时这一趟要记几次（排队中的多次点击合并到同一会话）
} = {}) {
  const started = Date.now();
  const pageUrl = String(target.pageUrl || '').trim();
  if (!pageUrl) return { ok: false, reason: '无可用内源下载页地址', transient: false, tookMs: 0 };
  let targetHost = '';
  let targetOrigin = '';
  try {
    const parsedPage = new URL(pageUrl);
    targetHost = parsedPage.host.toLowerCase();
    targetOrigin = parsedPage.origin;
  } catch (_) { return { ok: false, reason: '内源下载页地址无效', transient: false, tookMs: 0 }; }
  if (!findEdgeFn(env)) return { ok: false, reason: '本机没有找到 Edge', transient: false, tookMs: 0 };

  let edge = null;
  let cdp = null;
  let loginCopy = null;
  const observedApi = new Set();
  const observedReq = new Set();
  const inflightApi = new Set();
  const viewReqIds = new Set();
  let pageViewObserved = false;
  const dlEvents = [];
  let clickAt = 0;
  let postClickDownloadHit = false;

  const onEvent = msg => {
    if (!msg || !msg.method) return;
    const p = msg.params || {};
    if (msg.method === 'Browser.downloadWillBegin' || msg.method === 'Page.downloadWillBegin') {
      dlEvents.push({ guid: p.guid || '', url: p.url || '', file: p.suggestedFilename || '', at: Date.now() });
      if (clickAt) postClickDownloadHit = true;
      return;
    }
    if (msg.method === 'Target.targetCreated' || msg.method === 'Target.targetInfoChanged') {
      const info = p.targetInfo || {};
      const u = info.url || '';
      if (clickAt && (isDownloadLikeUrl(u, target.file) || (msg.method === 'Target.targetCreated' && info.type === 'page' && info.openerId))) {
        postClickDownloadHit = true;
      }
      return;
    }
    if (msg.method === 'Network.requestWillBeSent') {
      const u = p.request?.url || '';
      const verb = String(p.request?.method || 'GET').toUpperCase();
      const hdrs = p.request?.headers || {};
      const hasAuth = Object.keys(hdrs).some(k => k.toLowerCase() === 'authorization' && /^Bearer\s+\S+/i.test(String(hdrs[k] || '').trim()));
      if (verb === 'GET' && hasAuth && VIEW_URL_RE.test(u) && p.requestId) {
        viewReqIds.add(p.requestId);
      }
      if (clickAt) {
        const apiPath = sanitizeApiPath(u);
        if (apiPath) {
          observedApi.add(apiPath);
          observedReq.add(`${verb} ${apiPath}`);
          if (p.requestId) inflightApi.add(p.requestId);
        }
        if (isDownloadLikeUrl(u, target.file)) postClickDownloadHit = true;
      }
      return;
    }
    if (msg.method === 'Network.responseReceived') {
      if (p.requestId && viewReqIds.has(p.requestId)) {
        viewReqIds.delete(p.requestId);
        if (p.response?.status === 200) pageViewObserved = true;
      }
      const headers = p.response?.headers || {};
      const disp = String(headers['content-disposition'] || headers['Content-Disposition'] || '');
      if (clickAt && /attachment/i.test(disp)) postClickDownloadHit = true;
      return;
    }
    if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') {
      if (p.requestId) {
        inflightApi.delete(p.requestId);
        viewReqIds.delete(p.requestId);
      }
    }
  };

  try {
    edge = await launchEdge({
      startWaitMs: START_WAIT_MS,
      purpose: '内源下载记录',
      tag: 'hub-edge-openx',
      env,
      logger,
      signal,
      maxLifeMs: timeoutMs + 60000,
      prepare: tmp => { loginCopy = blankProfile ? { profile: '', copied: 0, cookies: false, blank: true } : copyLogin(tmp, env); },
    });
    running.add(edge);
    const deadline = Date.now() + timeoutMs;

    let page = null;
    for (let i = 0; i < 20 && !page; i += 1) {
      try {
        const list = listPages ? await listPages() : await (await fetch(`http://127.0.0.1:${edge.port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
        page = Array.isArray(list) ? list.find(t => t && t.type === 'page') : null;
      } catch (_) { /* 还没起来 */ }
      if (!page) await delay(300);
    }
    if (!page || !page.webSocketDebuggerUrl) throw new Error('无头 Edge 没有启动');

    cdp = await connect(page.webSocketDebuggerUrl, { openMs: 10000, sendMs: 15000, onEvent });
    const dlDir = path.join(edge.tmp, 'dl');
    fs.mkdirSync(dlDir, { recursive: true });
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Target.setDiscoverTargets', { discover: true }).catch?.(() => {});
    const dlBeh = await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dlDir, eventsEnabled: true });
    if (dlBeh && dlBeh.error) {
      await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
    }

    const canTryApi = target.releaseId != null && target.packageId != null;
    // 保证仅在下载记账真正成功后精准计 1 次浏览；缺附件编号回落 DOM 点击时再进下载页。
    // 只计浏览时同样先开站点首页（首页不计本项目浏览），登录就绪后在页面里调 1 次浏览接口，保证正好 1 次。
    const initialNavUrl = (canTryApi || viewOnly) && targetOrigin ? `${targetOrigin}/` : pageUrl;
    const nav = await cdp.send('Page.navigate', { url: initialNavUrl });
    let lastNetError = netCode(nav?.result?.errorText);
    let st = {};
    let loginSince = 0;
    let anonSince = 0;
    let clickedLogin = false;
    let errorSince = 0;
    let renav = 0;
    let ready = false;
    let failReason = '';
    let apiTried = false;
    let viewRetryAt = 0;

    // 1. 等单点登录就绪；拿到实名登录态后优先走同源轻量接口（零大文件流量、不受分页与加载遮罩影响），
    //    若缺少附件标识或接口未确认，再等下载页列表就绪且加载遮罩消失后走 DOM 点击兜底。
    while (Date.now() < deadline && !ready) {
      await delay(pollMs);
      if (signal?.aborted) { failReason = '已取消'; break; }
      if (cdp.closed || edge.closed) { failReason = '和无头 Edge 的连接断了'; break; }
      const ev = await cdp.send('Runtime.evaluate', { expression: AUTH_PAGE_STATE_SCRIPT, returnByValue: true, awaitPromise: true });
      if (signal?.aborted) { failReason = '已取消'; break; }
      st = ev?.result?.result?.value || {};
      if (st.errorPage) {
        if (st.netError) lastNetError = st.netError;
        errorSince = errorSince || Date.now();
        if (Date.now() - errorSince < ERROR_PAGE_MS) continue;
        if (renav < ERROR_PAGE_RETRIES) {
          renav += 1; errorSince = 0;
          await cdp.send('Page.navigate', { url: initialNavUrl });
          continue;
        }
        failReason = `页面没有打开（${lastNetError || '网络错误'}）`;
        break;
      }
      errorSince = 0;
      const onTarget = String(st.host || '').toLowerCase() === targetHost;
      if (looksLikeLogin(st, onTarget)) {
        pageViewObserved = false;
        viewReqIds.clear();
        loginSince = loginSince || Date.now();
        if (Date.now() - loginSince >= loginGraceMs) {
          failReason = `需要登录（停在 ${st.host || '登录页'}）`;
          break;
        }
        continue;
      }
      loginSince = 0;
      if (!onTarget || st.ready !== 'complete') continue;
      if (!st.authOk) {
        pageViewObserved = false;
        viewReqIds.clear();
        anonSince = anonSince || Date.now();
        if (!clickedLogin && Date.now() - anonSince >= 4000) {
          clickedLogin = true;
          await cdp.send('Runtime.evaluate', { expression: CLICK_LOGIN_SCRIPT, returnByValue: true });
          continue;
        }
        if (Date.now() - anonSince >= loginGraceMs) {
          failReason = '内源下载页未完成实名登录';
          break;
        }
        continue;
      }

      if (viewOnly) {
        if (Date.now() < viewRetryAt) continue;
        const viewEval = await cdp.send('Runtime.evaluate', { expression: buildViewRecordScript(target, { count: viewCount }), returnByValue: true, awaitPromise: true });
        const v = viewEval?.result?.result?.value || null;
        if (v && v.count > 0) {
          return { ok: true, method: 'edge-view', count: v.count, viewRecorded: true, apiPaths: [v.viewApiPath].filter(Boolean), apiRequests: [v.viewApiReq].filter(Boolean), loginCopy, tookMs: Date.now() - started };
        }
        if (v && v.needsLogin) {
          anonSince = anonSince || Date.now();
          if (Date.now() - anonSince < loginGraceMs) {
            if (!clickedLogin) { clickedLogin = true; await cdp.send('Runtime.evaluate', { expression: CLICK_LOGIN_SCRIPT, returnByValue: true }); }
            viewRetryAt = Date.now() + 4000;
            continue;
          }
          return { ok: false, needsLogin: true, sent: false, transient: true, reason: '内源未完成实名登录（浏览接口拒绝）', loginCopy, tookMs: Date.now() - started };
        }
        return { ok: false, transient: false, sent: !!(v && v.attempted), reason: '浏览记账未成功' + (v && v.status ? `（HTTP ${v.status}）` : ''), loginCopy, tookMs: Date.now() - started };
      }

      // 优先通路（项目 2）：同源轻量接口直调（无需等列表渲染、无需翻页、不产生大文件下载流量）。
      if (canTryApi && !apiTried) {
        apiTried = true;
        clickAt = Date.now();
        const apiEval = await cdp.send('Runtime.evaluate', { expression: buildApiRecordScript(target), returnByValue: true, awaitPromise: true });
        const apiRes = apiEval?.result?.result?.value || null;
        if (apiRes && apiRes.token) { tokenCache.remember(apiRes.token); delete apiRes.token; }
        if (apiRes && apiRes.ok) {
          if (apiRes.apiPath) observedApi.add(apiRes.apiPath);
          if (apiRes.apiReq) observedReq.add(apiRes.apiReq);
          if (apiRes.viewApiPath) observedApi.add(apiRes.viewApiPath);
          if (apiRes.viewApiReq) observedReq.add(apiRes.viewApiReq);
          return {
            ok: true,
            method: apiRes.method || 'api-download1',
            matchedText: target.packageTag || target.file || '',
            downloadTriggered: true,
            viewRecorded: !!apiRes.viewRecorded,
            apiPaths: [...observedApi].slice(0, 12),
            apiRequests: [...observedReq].slice(0, 12),
            loginCopy,
            tookMs: Date.now() - started,
          };
        }
        if (apiRes?.rateLimited) {
          return { ok: false, rateLimited: true, transient: true, reason: apiRes.reason, tookMs: Date.now() - started };
        }
        // 评审 Anti r2 必须改：记账请求已在页面里发出去、结果却不明（5xx、超时、页面脚本没回）时，可能其实已记上——
        // 不再在同一会话里点下载按钮重记，也不再补记（宁可少记一次，不重复记）。
        if (!apiRes || (apiRes.sent && !apiRes.ok)) {
          return { ok: false, transient: false, sent: true, reason: '记账请求已发出但结果不明（' + String((apiRes && apiRes.reason) || '页面没回结果').slice(0, 40) + '），不再重记',
            apiPaths: [...observedApi].slice(0, 12), apiRequests: [...observedReq].slice(0, 12), loginCopy, tookMs: Date.now() - started };
        }
        if (apiRes && apiRes.needsLogin) {
          apiTried = false;
          anonSince = anonSince || Date.now();
          if (!clickedLogin) {
            clickedLogin = true;
            await cdp.send('Runtime.evaluate', { expression: CLICK_LOGIN_SCRIPT, returnByValue: true });
          }
          continue;
        }
      }

      // 兜底通路准备：确保在 /download 页面、版本列表已出且加载遮罩（el-loading-mask）已淡出。
      if (!String(st.pathname || '').toLowerCase().includes('/download')) {
        await cdp.send('Page.navigate', { url: pageUrl });
        await delay(1000);
        continue;
      }
      if (!st.hasReleases || st.maskVisible) continue;
      ready = true;
    }

    if (!ready) {
      return {
        ok: false,
        needsLogin: !!loginSince || !!anonSince,
        transient: !signal?.aborted,
        reason: failReason || '内源下载页打开超时',
        loginCopy,
        tookMs: Date.now() - started,
      };
    }

    // 2. 兜底路径：在下载页定位版本与附件（支持展开折叠区、最多翻 10 页），命中后直调 DOM click。
    let located = null;
    for (let pageNo = 1; pageNo <= MAX_PAGES && Date.now() < deadline; pageNo += 1) {
      clickAt = Date.now();
      let loc = (await cdp.send('Runtime.evaluate', { expression: buildLocateScript(target, { clickDirect: true }), returnByValue: true }))?.result?.result?.value;
      if (loc && loc.needsExpand && loc.expandPoint) {
        await clickPoint(cdp, loc.expandPoint);
        await delay(1200);
        clickAt = Date.now();
        loc = (await cdp.send('Runtime.evaluate', { expression: buildLocateScript(target, { clickDirect: true }), returnByValue: true }))?.result?.result?.value;
      }
      if (loc && loc.found) { located = loc; break; }
      if (!loc || !loc.hasNext || pageNo >= MAX_PAGES) break;
      const moved = (await cdp.send('Runtime.evaluate', { expression: CLICK_NEXT_PAGE_SCRIPT, returnByValue: true }))?.result?.result?.value;
      if (!moved) break;
      await delay(1800);
    }

    if (!located || !located.found || !located.point) {
      return {
        ok: false,
        needsLogin: false,
        transient: false,
        reason: '内源下载页未找到目标版本或附件',
        loginCopy,
        tookMs: Date.now() - started,
      };
    }

    // 3. 等待直调 DOM click 触发下载/接口信号；若未观测到，再退回鼠标坐标点击主节点与备用节点。
    if (located.domClicked) {
      const waitUntil = Math.min(deadline, Date.now() + 3500);
      while (Date.now() < waitUntil && !postClickDownloadHit && !dlEvents.length) {
        if (signal?.aborted || cdp.closed || edge.closed) break;
        await delay(200);
      }
    }
    if (!postClickDownloadHit && !dlEvents.length) {
      const points = [located.point, ...(Array.isArray(located.altPoints) ? located.altPoints : [])];
      for (const pt of points) {
        clickAt = Date.now();
        await clickPoint(cdp, pt);
        const waitUntil = Math.min(deadline, Date.now() + 3500);
        while (Date.now() < waitUntil && !postClickDownloadHit && !dlEvents.length) {
          if (signal?.aborted || cdp.closed || edge.closed) break;
          await delay(200);
        }
        if (postClickDownloadHit || dlEvents.length) break;
      }
    }

    if (!postClickDownloadHit && !dlEvents.length) {
      return {
        ok: false,
        needsLogin: false,
        transient: true,
        reason: '点击附件后未观测到下载请求',
        matchedText: located.matchedText || '',
        apiPaths: [...observedApi].slice(0, 12),
        loginCopy,
        tookMs: Date.now() - started,
      };
    }

    // 4. 等点击后的业务统计请求落地（至少 1.2 秒、最多 2.5 秒），随后取消大文件下载并回收。
    const settleMin = Date.now() + 1200;
    const settleMax = Math.min(deadline, Date.now() + 2500);
    while (Date.now() < settleMax) {
      if (Date.now() >= settleMin && inflightApi.size === 0) break;
      await delay(150);
    }
    for (const ev of dlEvents) {
      if (ev.guid) {
        try { await cdp.send('Browser.cancelDownload', { guid: ev.guid }, 2000); } catch (_) {}
      }
    }

    let viewRecorded = pageViewObserved;
    if (!viewRecorded && !target.noView && !signal?.aborted && !cdp.closed && !edge.closed) {
      try {
        const viewEval = await cdp.send('Runtime.evaluate', { expression: buildViewRecordScript(target), returnByValue: true, awaitPromise: true });
        const viewRes = viewEval?.result?.result?.value || null;
        if (viewRes && viewRes.ok) {
          viewRecorded = true;
          if (viewRes.viewApiPath) observedApi.add(viewRes.viewApiPath);
          if (viewRes.viewApiReq) observedReq.add(viewRes.viewApiReq);
        }
      } catch (_) { /* 浏览记账失败静默跳过 */ }
    }

    return {
      ok: true,
      method: 'dom-click',
      matchedText: located.matchedText || '',
      downloadTriggered: dlEvents.length > 0 || postClickDownloadHit,
      viewRecorded,
      apiPaths: [...observedApi].slice(0, 12),
      apiRequests: [...observedReq].slice(0, 12),
      loginCopy,
      tookMs: Date.now() - started,
    };
  } catch (error) {
    const msg = error && error.message ? error.message : String(error || '未知错误');
    return {
      ok: false,
      needsLogin: false,
      transient: !/没有找到 Edge|已取消/.test(msg),
      reason: msg,
      loginCopy,
      tookMs: Date.now() - started,
    };
  } finally {
    try { cdp?.close(); } catch (_) {}
    if (edge) {
      running.delete(edge);
      await edge.close();
    }
  }
}

// 单次无头 Edge 会话批量记账（2026-12-04）：
// 全程只启停 1 次无头 Edge、完成 1 次单点登录，在同一页面上下文内按温和间隔（默认 450ms）顺序调轻量接口，
// 零大文件流量、无弹窗、不抢焦点；遇登录失效 / 429 限流 / 连续 2 次报错 / 退出信号立即熔断并清理进程与临时目录。
async function defaultRunBatchSession(targets, {
  env = process.env,
  logger = console,
  signal = null,
  timeoutMs = 0,
  loginGraceMs = DEFAULT_LOGIN_GRACE_MS,
  pollMs = 700,
  spacingMs = DEFAULT_BATCH_SPACING_MS,
  launchEdge = launchHeadlessEdge,
  connect = connectCdp,
  findEdgeFn = findEdge,
  blankProfile = false,
  listPages = null,
  onItemResult = null,
} = {}) {
  const started = Date.now();
  const list = Array.isArray(targets) ? targets.filter(x => x && x.releaseId != null && x.packageId != null) : [];
  if (!list.length) return { ok: false, results: [], reason: '无有效批量目标', transient: false, tookMs: 0 };
  const pageUrl = String(list[0].pageUrl || '').trim();
  if (!pageUrl) return { ok: false, results: [], reason: '无可用内源下载页地址', transient: false, tookMs: 0 };
  let targetHost = '';
  let targetOrigin = '';
  try {
    const parsedPage = new URL(pageUrl);
    targetHost = parsedPage.host.toLowerCase();
    targetOrigin = parsedPage.origin;
  } catch (_) { return { ok: false, results: [], reason: '内源下载页地址无效', transient: false, tookMs: 0 }; }
  if (!findEdgeFn(env)) return { ok: false, results: [], reason: '本机没有找到 Edge', transient: false, tookMs: 0 };

  const stepMs = Math.max(0, Math.min(5000, Number(spacingMs) || 0));
  const effTimeoutMs = timeoutMs > 0
    ? timeoutMs
    : Math.min(DEFAULT_BATCH_MAX_TIMEOUT_MS, Math.max(DEFAULT_TIMEOUT_MS, 60000 + list.length * (stepMs + 2500)));

  let edge = null;
  let cdp = null;
  let loginCopy = null;
  const dlEvents = [];
  const results = [];
  let succeeded = 0;
  let needsLogin = false;
  let rateLimited = false;
  let stoppedReason = '';

  const onEvent = msg => {
    if (!msg || !msg.method) return;
    if (msg.method === 'Browser.downloadWillBegin' || msg.method === 'Page.downloadWillBegin') {
      const p = msg.params || {};
      if (p.guid) {
        dlEvents.push({ guid: p.guid, at: Date.now() });
        // 意外触发浏览器下载时当场立即取消，不等整批结束，杜绝大文件落盘。
        if (cdp && !cdp.closed) {
          void Promise.resolve(cdp.send('Browser.cancelDownload', { guid: p.guid }, 2000)).catch(() => {});
        }
      }
    }
  };

  try {
    edge = await launchEdge({
      startWaitMs: START_WAIT_MS,
      purpose: `内源下载批量记录(${list.length})`,
      tag: 'hub-edge-openx',
      env,
      logger,
      signal,
      extraArgs: LIGHT_EDGE_ARGS,
      maxLifeMs: effTimeoutMs + 60000,
      prepare: tmp => { loginCopy = blankProfile ? { profile: '', copied: 0, cookies: false, blank: true } : copyLogin(tmp, env); },
    });
    running.add(edge);
    const deadline = Date.now() + effTimeoutMs;

    let page = null;
    for (let i = 0; i < 20 && !page; i += 1) {
      if (signal?.aborted) break;
      try {
        const pagesList = listPages ? await listPages() : await (await fetch(`http://127.0.0.1:${edge.port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
        page = Array.isArray(pagesList) ? pagesList.find(t => t && t.type === 'page') : null;
      } catch (_) { /* 还没起来 */ }
      if (!page) await delayAbortable(300, signal);
    }
    if (signal?.aborted) return { ok: false, results, reason: '已取消', transient: false, tookMs: Date.now() - started, loginCopy };
    if (!page || !page.webSocketDebuggerUrl) throw new Error('无头 Edge 没有启动');

    cdp = await connect(page.webSocketDebuggerUrl, { openMs: 10000, sendMs: 15000, onEvent });
    const dlDir = path.join(edge.tmp, 'dl');
    fs.mkdirSync(dlDir, { recursive: true });
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    const dlBeh = await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dlDir, eventsEnabled: true });
    if (dlBeh && dlBeh.error) {
      await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir });
    }

    // 批量轻量接口模式：先打开站点首页完成单点登录，避免进入项目下载页提前多计一次浏览；每条下载成功后精准计 1 次浏览。
    const initialNavUrl = targetOrigin ? `${targetOrigin}/` : pageUrl;
    const nav = await cdp.send('Page.navigate', { url: initialNavUrl });
    let lastNetError = netCode(nav?.result?.errorText);
    let loginSince = 0;
    let anonSince = 0;
    let clickedLogin = false;
    let errorSince = 0;
    let renav = 0;
    let authReady = false;
    let failReason = '';

    // 1. 等待内源单点登录完成（只等一次，整批共用此会话）。
    while (Date.now() < deadline && !authReady) {
      await delayAbortable(pollMs, signal);
      if (signal?.aborted) { failReason = '已取消'; break; }
      if (cdp.closed || edge.closed) { failReason = '和无头 Edge 的连接断了'; break; }
      const ev = await cdp.send('Runtime.evaluate', { expression: AUTH_PAGE_STATE_SCRIPT, returnByValue: true, awaitPromise: true });
      const st = ev?.result?.result?.value || {};
      if (st.errorPage) {
        if (st.netError) lastNetError = st.netError;
        errorSince = errorSince || Date.now();
        if (Date.now() - errorSince < ERROR_PAGE_MS) continue;
        if (renav < ERROR_PAGE_RETRIES) {
          renav += 1; errorSince = 0;
          await cdp.send('Page.navigate', { url: initialNavUrl });
          continue;
        }
        failReason = `页面没有打开（${lastNetError || '网络错误'}）`;
        break;
      }
      errorSince = 0;
      const onTarget = String(st.host || '').toLowerCase() === targetHost;
      if (looksLikeLogin(st, onTarget)) {
        loginSince = loginSince || Date.now();
        if (Date.now() - loginSince >= loginGraceMs) {
          failReason = `需要登录（停在 ${st.host || '登录页'}）`;
          needsLogin = true;
          break;
        }
        continue;
      }
      loginSince = 0;
      if (!onTarget || st.ready !== 'complete') continue;
      if (!st.authOk) {
        anonSince = anonSince || Date.now();
        if (!clickedLogin && Date.now() - anonSince >= 4000) {
          clickedLogin = true;
          await cdp.send('Runtime.evaluate', { expression: CLICK_LOGIN_SCRIPT, returnByValue: true });
          continue;
        }
        if (Date.now() - anonSince >= loginGraceMs) {
          failReason = '内源下载页未完成实名登录';
          needsLogin = true;
          break;
        }
        continue;
      }
      authReady = true;
    }

    if (!authReady) {
      return {
        ok: false,
        results,
        needsLogin: needsLogin || !!loginSince || !!anonSince,
        transient: !signal?.aborted,
        reason: failReason || '内源下载页打开超时',
        loginCopy,
        tookMs: Date.now() - started,
      };
    }

    // 2. 在同一已登录页面上下文里按序批量调轻量接口（第 0 条校验 is_login_w3，后续跳过重复校验）。
    let consecutiveErrors = 0;
    let loginRetried = false;
    for (let i = 0; i < list.length; i += 1) {
      if (signal?.aborted) { stoppedReason = 'aborted'; break; }
      if (cdp.closed || edge.closed) { stoppedReason = 'edge-closed'; break; }
      if (Date.now() >= deadline) { stoppedReason = 'timeout'; break; }
      if (i > 0 && stepMs > 0) {
        await delayAbortable(stepMs, signal);
        if (signal?.aborted || cdp.closed || edge.closed) { stoppedReason = signal?.aborted ? 'aborted' : 'edge-closed'; break; }
      }
      const cur = list[i];
      const itemStart = Date.now();
      const apiEval = await cdp.send('Runtime.evaluate', {
        expression: buildApiRecordScript(cur, { skipLoginCheck: i > 0 }),
        returnByValue: true,
        awaitPromise: true,
      });
      const apiRes = apiEval?.result?.result?.value || null;
      if (apiRes && apiRes.token) { tokenCache.remember(apiRes.token); delete apiRes.token; }
      // 第 0 条若发现还没完成实名登录且还没点过顶栏登录，尝试点一次并等待跳转再试第 0 条。
      if (!signal?.aborted && i === 0 && apiRes && apiRes.needsLogin && !loginRetried && !clickedLogin) {
        loginRetried = true;
        clickedLogin = true;
        await cdp.send('Runtime.evaluate', { expression: CLICK_LOGIN_SCRIPT, returnByValue: true });
        let reAuthed = false;
        const waitLoginUntil = Math.min(deadline, Date.now() + Math.min(loginGraceMs, 25000));
        while (Date.now() < waitLoginUntil && !signal?.aborted && !cdp.closed && !edge.closed) {
          await delayAbortable(pollMs, signal);
          if (signal?.aborted) break;
          const ev = await cdp.send('Runtime.evaluate', { expression: AUTH_PAGE_STATE_SCRIPT, returnByValue: true, awaitPromise: true });
          const st2 = ev?.result?.result?.value || {};
          if (String(st2.host || '').toLowerCase() === targetHost && st2.ready === 'complete' && st2.authOk) {
            reAuthed = true;
            break;
          }
        }
        if (reAuthed) { i -= 1; continue; }
      }

      const key = recordKeyOf(cur);
      const itemTookMs = Date.now() - itemStart;
      let rec;
      if (apiRes && apiRes.ok) {
        consecutiveErrors = 0;
        succeeded += 1;
        rec = {
          key,
          version: cur.version,
          ok: true,
          method: apiRes.method || 'api-download1',
          viewRecorded: !!apiRes.viewRecorded,
          apiPaths: [apiRes.apiPath, apiRes.viewApiPath].filter(Boolean),
          apiRequests: [apiRes.apiReq, apiRes.viewApiReq].filter(Boolean),
          status: apiRes.status || 0,
          tookMs: itemTookMs,
        };
      } else if (apiRes && apiRes.needsLogin) {
        needsLogin = true;
        stoppedReason = 'needs-login';
        rec = { key, version: cur.version, ok: false, needsLogin: true, transient: true, reason: apiRes.reason || '未实名登录', tookMs: itemTookMs };
      } else if (apiRes && apiRes.rateLimited) {
        rateLimited = true;
        stoppedReason = 'rate-limited';
        rec = { key, version: cur.version, ok: false, rateLimited: true, transient: true, status: 429, reason: apiRes.reason || '内源请求限流', tookMs: itemTookMs };
      } else {
        consecutiveErrors += 1;
        const sent = !apiRes || !!apiRes.sent;
        rec = {
          key,
          version: cur.version,
          ok: false,
          sent,
          transient: !sent,
          status: apiRes?.status || 0,
          reason: String((apiRes && apiRes.reason) || '页面没回结果').slice(0, 60),
          tookMs: itemTookMs,
        };
      }
      results.push(rec);
      try { onItemResult?.(cur, rec); } catch (_) {}
      if (needsLogin || rateLimited) break;
      if (consecutiveErrors >= 2) { stoppedReason = 'consecutive-errors'; break; }
    }

    // 防御兜底：如有任何意外触发的浏览器下载，立即取消。
    for (const ev of dlEvents) {
      if (ev.guid) {
        try { await cdp.send('Browser.cancelDownload', { guid: ev.guid }, 2000); } catch (_) {}
      }
    }

    return {
      ok: succeeded > 0,
      succeeded,
      total: list.length,
      results,
      needsLogin,
      rateLimited,
      stoppedReason,
      transient: !signal?.aborted,
      reason: succeeded > 0 ? '' : (stoppedReason || failReason || '批量记账未完成'),
      loginCopy,
      tookMs: Date.now() - started,
    };
  } catch (error) {
    const msg = error && error.message ? error.message : String(error || '未知错误');
    return {
      ok: succeeded > 0,
      succeeded,
      total: list.length,
      results,
      needsLogin,
      rateLimited,
      stoppedReason: stoppedReason || 'exception',
      transient: !/没有找到 Edge|已取消/.test(msg),
      reason: msg,
      loginCopy,
      tookMs: Date.now() - started,
    };
  } finally {
    try { cdp?.close(); } catch (_) {}
    if (edge) {
      running.delete(edge);
      await edge.close();
    }
  }
}

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return (...args) => electron.net.fetch(...args);
  } catch (_) {}
  return globalThis.fetch;
}

async function recordViewWithToken({ fetchImpl, origin, token, viewPath, signal = null, signedOut = () => false, timeoutMs = VIEW_TIMEOUT_MS } = {}) {
  if (!origin || !token || !viewPath || typeof fetchImpl !== 'function') return { ok: false };
  if (signal?.aborted || signedOut()) return { ok: false };
  const vac = new AbortController();
  const onAbort = () => vac.abort();
  if (signal) {
    if (signal.aborted) vac.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const waitMs = Math.max(100, Math.min(VIEW_TIMEOUT_MS, Number(timeoutMs) || VIEW_TIMEOUT_MS));
  const timer = setTimeout(() => vac.abort(), waitMs);
  timer.unref?.();
  try {
    const r = await fetchImpl(origin + viewPath, {
      cache: 'no-store',
      redirect: 'error',
      headers: { Authorization: 'Bearer ' + token },
      signal: vac.signal,
    });
    if (!r || !r.ok) return { ok: false, unauth: !!r && tokenCache.isUnauth(r.status, null) };
    let body = null;
    try {
      if (typeof r.text === 'function') body = JSON.parse(String(await r.text()).trim());
      else if (typeof r.json === 'function') body = await r.json();
    } catch (_) {}
    const ok = !!(body && (String(body.code) === '0' || body.code === 200));
    return ok ? { ok } : { ok, unauth: tokenCache.isUnauth(r.status, body) };
  } catch (_) {
    return { ok: false };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// 外链包（urlSource=0）POST log1，其余 GET download1（不跟随跳转：回 302 / opaqueredirect 即已记上，不下载大文件）。
const DOWNLOAD1_PATH = '/openxApi/project/release_id/download1';
const LOG1_PATH = '/openxApi/report/project_version_download/log1';
// 结果里 sent：记账请求（download1 / log1）是否已经发出去——发出去之后的失败可能其实已记上，不能再退回 Edge 重记（评审 Claude P2-3）。
async function recordWithToken(target, opts = {}) {
  const mark = { sent: false };
  const r = await recordWithTokenOnce(target, opts, mark);
  return r.ok || r.unauth ? r : { ...r, sent: mark.sent };
}
async function recordWithTokenOnce(target, { fetchImpl, token, signal = null, timeoutMs = 15000, site = '', signedOut = () => false } = {}, mark = { sent: false }) {
  let origin = '';
  try { origin = new URL(site || openxConfig.api).origin; } catch (_) {}
  if (!origin || !token || typeof fetchImpl !== 'function') return { ok: false, reason: '没有口令或网络' };
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const auth = { Authorization: 'Bearer ' + token };
  const call = (p, init = {}) => fetchImpl(origin + p, { cache: 'no-store', signal: ac.signal, ...init, headers: { ...auth, ...(init.headers || {}) } });
  const readJson = async r => { try { return JSON.parse(String(await r.text()).trim()); } catch (_) { return null; } };
  const header = (r, name) => String((r && r.headers && typeof r.headers.get === 'function' && r.headers.get(name)) || '').toLowerCase();
  const finishWithView = async okOut => {
    if (ac.signal.aborted || signedOut()) return { ...okOut, viewRecorded: false };
    const viewPath = target.noView ? '' : buildViewApiPath(target);
    if (!viewPath) return { ...okOut, viewRecorded: false };
    const view = await recordViewWithToken({
      fetchImpl,
      origin,
      token,
      viewPath,
      signal: ac.signal,
      signedOut,
      timeoutMs: Math.min(VIEW_TIMEOUT_MS, timeoutMs),
    });
    const viewApiPath = sanitizeApiPath(origin + viewPath);
    return {
      ...okOut,
      viewRecorded: !!view.ok,
      ...(view.ok && viewApiPath ? { viewApiPath, viewApiReq: 'GET ' + viewApiPath } : {}),
    };
  };
  try {
    if (ac.signal.aborted || signedOut()) return { ok: false, reason: '已取消' };
    const a = await call('/openxApi/common/is_login_w3', { redirect: 'error' });
    if (a.status === 429) return { ok: false, rateLimited: true, reason: 'token-login-http-429' };
    const ab = await readJson(a);
    if (tokenCache.isUnauth(a.status, ab) || (ab && ab.data === false)) return { ok: false, unauth: true };
    // 审查 #5：必须是内源自己的 JSON 且 code 为 0 才往下记（公司网关的 200 确认页、跳转等不算登录有效，退回 Edge 那条路）。
    if (!a.ok || !ab || (String(ab.code) !== '0' && ab.code !== 200)) return { ok: false, reason: 'token-login-check-failed' };
    if (ac.signal.aborted || signedOut()) return { ok: false, reason: '已取消' };
    if (target.urlSource != null && Number(target.urlSource) === 0 && target.projectId) {
      mark.sent = true;
      const r = await call(LOG1_PATH, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: String(target.releaseVersion || ''), releaseId: Number(target.releaseId), packageId: Number(target.packageId), projectId: Number(target.projectId) }) });
      const j = await readJson(r);
      if (r.status === 429) return { ok: false, rateLimited: true, reason: 'token-log1-http-429' };
      if (tokenCache.isUnauth(r.status, j)) return { ok: false, unauth: true };
      if (r.ok && j && (String(j.code) === '0' || j.code === 200)) {
        return await finishWithView({ ok: true, method: 'token-log1', apiPath: LOG1_PATH, apiReq: 'POST ' + LOG1_PATH });
      }
      return { ok: false, reason: 'token-log1-failed-' + r.status };
    }
    const url = `${DOWNLOAD1_PATH}?releaseId=${encodeURIComponent(target.releaseId)}&packageId=${encodeURIComponent(target.packageId)}`;
    const okOut = { ok: true, method: 'token-download1', apiPath: DOWNLOAD1_PATH, apiReq: 'GET ' + DOWNLOAD1_PATH };
    const dlAc = new AbortController();
    const onOuterAbort = () => dlAc.abort();
    if (ac.signal.aborted) dlAc.abort();
    else ac.signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      let r;
      mark.sent = true;
      try { r = await call(url, { redirect: 'manual', signal: dlAc.signal }); }
      catch (error) {
        // 2026-11-29 m7 端到端发现、本机 Electron 探针证实：Electron net.fetch 在 redirect:'manual' 下收到 302 不回响应、而是抛
        // 「Redirect was cancelled」——这时请求已到内源、下载量已记上。原来当成失败，退回 Edge 又记一次（重复记账）。
        if (!ac.signal.aborted && /redirect was cancelled/i.test(String((error && error.message) || error))) return await finishWithView(okOut);
        throw error;
      }
      // 停在跳转（浏览器语义是 opaqueredirect，Node / Electron 拿到 3xx）就是记上了，不往下取文件。
      if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) { dlAc.abort(); return await finishWithView(okOut); }
      if (r.status === 401 || r.status === 403) { dlAc.abort(); return { ok: false, unauth: true }; }
      if (r.status === 429) { dlAc.abort(); return { ok: false, rateLimited: true, reason: 'token-download1-http-429' }; }
      if (r.ok) {
        const ct = header(r, 'content-type');
        const disp = header(r, 'content-disposition');
        if (disp.includes('attachment') || (!ct.includes('json') && !ct.includes('text/html'))) { dlAc.abort(); return await finishWithView(okOut); }
        if (ct.includes('json')) {
          const body = await readJson(r);
          if (body && (String(body.code) === '0' || body.code === 200)) return await finishWithView(okOut);
          if (tokenCache.isUnauth(r.status, body)) return { ok: false, unauth: true };
          return { ok: false, reason: 'token-download1-code-' + (body ? String(body.code).slice(0, 8) : 'invalid') };
        }
        dlAc.abort();
        return { ok: false, reason: 'token-download1-html' };
      }
      dlAc.abort();
      return { ok: false, reason: 'token-download1-http-' + r.status };
    } finally {
      ac.signal.removeEventListener('abort', onOuterAbort);
    }
  } catch (error) {
    return { ok: false, reason: ac.signal.aborted ? 'token-timeout' : 'token-err' };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function createOpenxDownloadRecorder({
  dataDir,
  env = process.env,
  fetchImpl = null,
  logger = console,
  onChange = () => {},
  runSession = null,
  runBatchSession = null,
  batchSpacingMs = Number(env.AI_HUB_OPENX_BATCH_SPACING_MS) >= 0 && String(env.AI_HUB_OPENX_BATCH_SPACING_MS || '').trim() !== ''
    ? Number(env.AI_HUB_OPENX_BATCH_SPACING_MS) : DEFAULT_BATCH_SPACING_MS,
  now = Date.now,
  resumeDelayMs = Number(env.AI_HUB_OPENX_RECORD_RESUME_DELAY_MS) || DEFAULT_RESUME_DELAY_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  loginGraceMs = DEFAULT_LOGIN_GRACE_MS,
  getToken = () => tokenCache.get(),
  clearToken = () => tokenCache.clear(),
  tokenFetchImpl = null,
  credential = undefined,
} = {}) {
  const baseDir = dataDir ? path.join(dataDir, 'app-update') : '';
  const stateFile = baseDir ? path.join(baseDir, RECORD_FILE) : '';
  const offFlagFile = baseDir ? path.join(baseDir, OFF_FLAG_FILE) : '';
  const hasInjectedRunner = typeof runSession === 'function';
  const hasInjectedBatchRunner = typeof runBatchSession === 'function';
  // 未注入单条 runSession（即正式运行）或显式注入 runBatchSession 时，多条补记统一走单次无头 Edge 批量会话。
  const useBatchSession = hasInjectedBatchRunner || !hasInjectedRunner;
  const cred = credential !== undefined ? credential : ((hasInjectedRunner || hasInjectedBatchRunner) ? null : require('./openx-credential').sharedCredential());
  // 2026-12-06 w3 登录中心：原来「全新空白配置」那一趟改在登录中心的临时页面里跑（带 w3 单点登录、令牌不落盘）；
  // 登录中心开着时第一趟就走它，复制本机 Edge 登录态作第二趟兜底。记账口径与补记策略不变。
  const viaCenter = runner => async (target, opts) => {
    const route = require('./w3-login-route');
    const center = route.getCenter();
    if (!center) return runner(target, opts);
    const result = await center.withPage({ feature: 'openx-record', signal: opts.signal, writes: true }, async page => {
      const pe = route.pageAsEdge(page);
      const r = await runner(target, { ...opts, signal: page.signal || opts.signal, blankProfile: true, findEdgeFn: pe.find, launchEdge: pe.launch, connect: pe.connect, listPages: pe.listPages });
      // 一个会话结果含任意已派发的项目，都交给现有结算流程逐项处理。
      if (r?.needsLogin && r.sent !== true && !r.results?.length) return { ...r, writePhaseEntered: false };
      return r;
    });
    if (result?.paused) return { ...result, noToken: true, transient: true, reason: result.error };
    if (route.canFallback(result)) {
      const closed = await center.closeIdle() !== false;
      const paused = route.pausedResult(center);
      if (paused) return { ...paused, noToken: true, transient: true, reason: paused.error };
      if (closed && !opts.signal?.aborted) return runner(target, { ...opts, blankProfile: false });
    }
    if (result?.uncertain) return { ...result, reason: result.error, sent: true, transient: false };
    return result?.unavailable ? { ...result, reason: result.error, transient: true } : result;
  };
  const sessionRunner = hasInjectedRunner ? runSession : viaCenter(defaultRunSession);
  const batchRunner = hasInjectedBatchRunner ? runBatchSession : viaCenter(defaultRunBatchSession);

  let store = stateFile ? loadStore(stateFile) : emptyStore();
  let queue = Promise.resolve();
  let resumeTimer = null;
  let activeAbort = null;
  let disposed = false;
  let draining = false;

  const isFeatureActive = () => {
    if (env.AI_HUB_OPENX_RECORD === '0') return false;
    return hasInjectedRunner || hasInjectedBatchRunner || openxSource.active(env);
  };

  const isInLongCooldown = () => !!((store.edgeLoginFails || 0) >= EDGE_LOGIN_FAIL_LONG_THRESHOLD
    && store.edgeFailAt && now() - store.edgeFailAt < EDGE_NO_ACCOUNT_COOLDOWN_MS);
  const edgeCooldownMs = () => ((store.edgeLoginFails || 0) >= EDGE_LOGIN_FAIL_LONG_THRESHOLD
    ? EDGE_NO_ACCOUNT_COOLDOWN_MS : EDGE_RETRY_AFTER_MS);
  const isInEdgeCooldown = () => !!(store.edgeFailAt && now() - store.edgeFailAt < edgeCooldownMs());
  const isLoginFailRes = res => !!(res && (res.needsLogin || /需要登录|未完成实名登录|未实名登录/.test(String(res.reason || ''))));

  const isEnabled = () => {
    if (!isFeatureActive()) return false;
    if (!offFlagFile) return true;
    try { return !fs.existsSync(offFlagFile); } catch (_) { return true; }
  };

  const persist = () => { if (stateFile) saveStore(stateFile, store); };

  const notify = info => {
    try { onChange(info); } catch (_) {}
  };

  const syncPendingHead = () => {
    store.pendingQueue = (store.pendingQueue || []).slice(0, MAX_PENDING_QUEUE);
    store.pending = store.pendingQueue[0] || null;
  };
  const upsertPending = (entry, { preserveMeta = false } = {}) => {
    const key = recordKeyOf(entry);
    if (!key) return;
    const idx = (store.pendingQueue || []).findIndex(x => recordKeyOf(x) === key);
    if (idx >= 0) {
      const prev = store.pendingQueue[idx];
      store.pendingQueue[idx] = preserveMeta ? {
        ...prev,
        ...entry,
        queuedAt: Math.min(Number(prev.queuedAt) || now(), Number(entry.queuedAt) || now()),
        attempts: Math.max(Number(prev.attempts) || 0, Number(entry.attempts) || 0),
      } : entry;
    } else {
      store.pendingQueue.push(entry);
    }
    if (store.pendingQueue.length > MAX_PENDING_QUEUE) {
      store.pendingQueue = store.pendingQueue.slice(-MAX_PENDING_QUEUE);
    }
    syncPendingHead();
  };
  const removePending = key => {
    if (!key) return;
    store.pendingQueue = (store.pendingQueue || []).filter(x => recordKeyOf(x) !== key);
    syncPendingHead();
  };

  function setEnabled(on) {
    if (!offFlagFile) return isEnabled();
    try {
      if (on) {
        fs.rmSync(offFlagFile, { force: true });
      } else {
        fs.mkdirSync(path.dirname(offFlagFile), { recursive: true });
        fs.writeFileSync(offFlagFile, new Date(now()).toISOString(), 'utf8');
        // 关闭开关时立即中断在途记账会话并清空待补记队列。
        try { activeAbort?.abort(); } catch (_) {}
        if (store.pendingQueue.length || store.pending) {
          store.pendingQueue = [];
          syncPendingHead();
          persist();
        }
      }
    } catch (error) {
      logger.warn?.('[openx-record] 保存内源下载记录开关失败：', error.message);
    }
    return isEnabled();
  }

  function isRecorded(targetOrVersion) {
    const key = recordKeyOf(targetOrVersion);
    return !!(key && store.recorded && store.recorded[key]);
  }

  function isAmbiguous(targetOrVersion) {
    const key = recordKeyOf(targetOrVersion);
    return !!(key && store.ambiguous && store.ambiguous[key]);
  }

  function statusFor(targetOrVersion) {
    const key = recordKeyOf(targetOrVersion);
    if (!key) return null;
    if (store.recorded && store.recorded[key]) {
      return { version: typeof targetOrVersion === 'string' ? normVersion(targetOrVersion) : (targetOrVersion.version || key), key, status: 'recorded', at: store.recorded[key].at, cached: true };
    }
    if (store.ambiguous && store.ambiguous[key]) {
      return { version: typeof targetOrVersion === 'string' ? normVersion(targetOrVersion) : (targetOrVersion.version || key), key, status: 'ambiguous', at: store.ambiguous[key].at };
    }
    const p = (store.pendingQueue || []).find(x => recordKeyOf(x) === key);
    if (p) {
      return { version: p.version || key, key, status: 'pending', at: new Date(p.queuedAt || now()).toISOString() };
    }
    return null;
  }
  const pausedForSignOut = () => {
    const route = require('./w3-login-route');
    return route.pausedResult(route.getCenter());
  };
  function isSignedOut(signal) { return signal?.aborted || !!pausedForSignOut(); }

  function normalizeTarget(raw = {}) {
    const kind = String(raw.kind || 'update').trim();
    const version = normVersion(raw.version || (kind === 'component' ? '' : raw.releaseVersion) || '');
    const releaseVersion = String(raw.releaseVersion || (version ? `v${version}` : '')).trim();
    const projectId = raw.projectId != null ? raw.projectId : (openxSource.PROJECT_ID || null);
    const isOtherProject = projectId != null && openxSource.PROJECT_ID && Number(projectId) !== Number(openxSource.PROJECT_ID);
    const projectName = String(raw.projectName || projectSlugFromPageUrl(raw.pageUrl) || (isOtherProject ? '' : openxSource.projectName()) || '').trim();
    const pageUrl = String(raw.pageUrl || (projectName ? openxSource.downloadPageUrl(projectName) : '') || openxSource.downloadPageUrl() || '').trim();
    return {
      version,
      projectId,
      releaseId: raw.releaseId != null ? raw.releaseId : null,
      releaseVersion,
      packageId: raw.packageId != null ? raw.packageId : null,
      packageTag: String(raw.packageTag || '').trim(),
      urlSource: raw.urlSource != null ? raw.urlSource : null,
      file: String(raw.file || '').trim(),
      projectName,
      pageUrl,
      kind,
      // 2026-12-17（产品口径 12-17）：每次下载都记，不按「这一版记过」去重（force）；下载不顺带计浏览（noView）。
      ...(raw.force ? { force: true } : {}),
      ...(raw.noView ? { noView: true } : {}),
    };
  }

  // acquire：是否允许开无头 Edge 记账。新的下载要；启动补记（启动 3 分钟后）也要——
  async function executeRecord(item, { fromPending = false, acquire = !fromPending } = {}) {
    const key = recordKeyOf(item);
    const label = item.releaseVersion || item.version || key;
    if (disposed) return { version: item.version, key, status: 'skipped', reason: '已停止' };
    if (!isEnabled()) return { version: item.version, key, status: 'skipped', reason: '已关闭' };
    if (!key) return { version: '', key: '', status: 'skipped', reason: '无版本或发布标识' };
    if (!item.force && isRecorded(item)) {
      removePending(key);
      persist();
      const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
      notify(rec);
      return rec;
    }
    if (!item.force && isAmbiguous(item)) {
      removePending(key);
      persist();
      return { ...statusFor(item), sent: true };
    }
    const signOut = require('./w3-login-route').signOutSignal();
    const signedOut = () => isSignedOut(signOut);
    // 2026-12-15（第 3 轮审查）：已退出 w3 登录时这次不记，也不留待补记（待补记已取消，界面不再提示「登录后自动补记」）。
    const paused = () => { removePending(key); persist(); return { version: item.version, key, status: 'skipped', reason: '已退出 w3 登录，这次下载不计入' }; };
    if (signedOut()) return paused();

    // 解析下载页地址：优先用已保存的 pageUrl，否则从匿名 by_project_id 现取 data.name。
    let pageUrl = item.pageUrl;
    if (!pageUrl && fetchImpl) {
      pageUrl = await openxSource.resolveDownloadPageUrl({ fetchImpl, env, now });
    }
    if (signedOut()) return paused();
    if (!pageUrl) {
      store.stats.attempted += 1;
      store.stats.failed += 1;
      store.stats.lastStatus = 'failed';
      store.stats.lastReason = '无可用内源下载页地址';
      store.stats.lastVersion = label;
      store.stats.lastAt = new Date(now()).toISOString();
      removePending(key);
      persist();
      const out = { version: item.version, key, status: 'failed', reason: store.stats.lastReason };
      notify(out);
      return out;
    }

    const existing = (store.pendingQueue || []).find(x => recordKeyOf(x) === key);
    const attempts = Number(existing?.attempts ?? (fromPending ? item.attempts : 0)) || 0;
    const nextPending = { ...item, pageUrl, queuedAt: item.queuedAt || now(), attempts };
    upsertPending(nextPending);
    persist();
    notify({ version: item.version, key, status: 'pending', at: new Date(now()).toISOString() });

    activeAbort = new AbortController();
    const signal = signOut ? AbortSignal.any([activeAbort.signal, signOut]) : activeAbort.signal;
    let res;
    // 所以记账改为在无头 Edge 的内源下载页里调接口（defaultRunSession → buildApiRecordScript，11-28 前成功的就是这条路）。
    let ranEdge = false;
    const hasIds = item.releaseId != null && item.packageId != null;
    const tokenFetch = tokenFetchImpl || fetchImpl || defaultFetch();
    const startedAt = now();
    const token = hasIds ? String((typeof getToken === 'function' && getToken()) || '') : '';
    let tokenFail = null;
    if (token && typeof tokenFetch === 'function') {
      const t = await recordWithToken(item, { fetchImpl: tokenFetch, token, signal, signedOut }).catch(error => ({ ok: false, sent: true, reason: String((error && error.message) || error) }));
      if (t.ok) {
        res = {
          ok: true,
          method: t.method,
          viewRecorded: !!t.viewRecorded,
          apiPaths: [t.apiPath, t.viewApiPath].filter(Boolean),
          apiRequests: [t.apiReq, t.viewApiReq].filter(Boolean),
          tookMs: now() - startedAt,
        };
      } else {
        tokenFail = t;
        if (t.unauth) { try { tokenCache.reject(token); clearToken(); } catch (_) {} }
      }
    }
    // 已派出的记账缺回执时保留待核验记录。明确的限流按原有队列处理。
    if (tokenFail?.sent && !tokenFail.unauth && !tokenFail.rateLimited) {
      res = { ok: false, sent: true, transient: false, tookMs: now() - startedAt, reason: '带登录口令记下载量结果不明，不再重记' };
    }
    if (tokenFail?.rateLimited) res = { ok: false, rateLimited: true, transient: true, reason: tokenFail.reason, tookMs: now() - startedAt };
    if (!res && cred) {
      if (!acquire || isInLongCooldown()) res = { ok: false, transient: true, noToken: true, tookMs: now() - startedAt, reason: isInLongCooldown() ? '无内源账号长冷却中，暂不开浏览器' : '等下次启动后补记' };
      // 评审 Claude P2-6 / Codex P2-4：没有附件 id 的待补记不在下载页上点（会真的下大文件），等下次真正下载时再记。
      // 评审 Anti 建议 #3：计一次失败次数，3 次后出队，不占坑 30 天。
      else if (!hasIds && fromPending) res = { ok: false, transient: true, tookMs: now() - startedAt, reason: '缺少附件编号，等下次真正下载时再记' };
    }
    try {
      // 没有附件 id（只能在下载页上点）或测试注入的会话：走无头 Edge 下载页会话；上一次没记上时这次用全新空白配置。
      if (!res && !signedOut()) {
        ranEdge = true;
        res = await sessionRunner({ ...item, pageUrl }, { env, logger, signal, timeoutMs, loginGraceMs, blankProfile: attempts >= 1 });
      }
    } catch (error) {
      res = { ok: false, transient: true, reason: error && error.message ? error.message : String(error) };
    } finally {
      activeAbort = null;
    }

    // Hub 正在退出（例如用户秒点「立即重启」）：保留已落盘的 pending，留给新版本启动后补记，不覆盖也不计失败。
    if (disposed) {
      if (res?.sent && res.transient === false) return settleBatchItem(item, res, { fromPending, ranEdge });
      return { version: item.version, key, status: 'skipped', reason: '进程退出待下次补记' };
    }
    if (signedOut() && !res?.ok && !res?.sent && !res?.rateLimited) return paused();

    const atIso = new Date(now()).toISOString();
    store.stats.attempted += 1;
    store.stats.lastVersion = item.kind === 'component' ? label : (item.version || label);
    store.stats.lastAt = atIso;
    store.stats.lastTookMs = Number(res?.tookMs || 0);
    if (Array.isArray(res?.apiPaths) && res.apiPaths.length) store.stats.lastApiPaths = res.apiPaths.slice(0, 12);
    if (Array.isArray(res?.apiRequests) && res.apiRequests.length) store.stats.lastApiRequests = res.apiRequests.slice(0, 12);

    if (res && res.ok) {
      store.recorded[key] = {
        at: atIso,
        version: item.version,
        releaseVersion: item.releaseVersion,
        file: item.file,
        kind: item.kind,
        method: res.method || 'dom-click',
        apiPaths: Array.isArray(res.apiPaths) ? res.apiPaths.slice(0, 12) : [],
        apiRequests: Array.isArray(res.apiRequests) ? res.apiRequests.slice(0, 12) : [],
      };
      removePending(key);
      if (ranEdge) {
        store.edgeFailAt = 0;
        store.edgeLoginFails = 0;
      }
      store.stats.succeeded += 1;
      store.stats.lastStatus = 'recorded';
      store.stats.lastReason = '';
      persist();
      const out = { version: item.version, key, status: 'recorded', at: atIso, method: res.method || 'dom-click' };
      notify(out);
      logger.info?.(`[openx-record] 已计入内源下载记录 ${label}（${res.tookMs || 0}ms）`);
      return out;
    }

    const reason = String(res?.reason || '后台记录未完成');
    store.stats.failed += 1;
    store.stats.lastStatus = 'failed';
    store.stats.lastReason = reason;
    const nextAttempts = res?.noToken || res?.rateLimited ? attempts : attempts + 1;
    if (res?.sent && !res.rateLimited && res.transient === false) {
      // 评审防重：请求已发出但响应不明，记入 ambiguous，跨启动后历史/跨版补记不再重发。
      store.ambiguous = store.ambiguous || {};
      store.ambiguous[key] = { at: atIso, version: item.version, releaseVersion: item.releaseVersion, reason };
      removePending(key);
    } else {
      // 2026-12-15（总负责人 #1713）：没记成就算了，不留待补记、不再重试（nextAttempts 只留给统计口径）。
      void nextAttempts;
      removePending(key);
    }
    if (ranEdge || res?.rateLimited) {
      store.edgeFailAt = now();
      if (isLoginFailRes(res)) store.edgeLoginFails = (store.edgeLoginFails || 0) + 1;
    }
    persist();
    logger.warn?.(`[openx-record] 后台计入内源下载未完成（不影响本次更新）${label}：${reason}`);
    const out = { version: item.version, key, status: 'failed', reason, ranEdge, needsLogin: isLoginFailRes(res), rateLimited: !!res?.rateLimited, sent: !!res?.sent };
    notify(out);
    return out;
  }

  // 结算批量里的单条结果：成功与已发出不明项立即落盘，避免秒点重启丢失已记账结果导致重复计数。
  function settleBatchItem(item, res, { fromPending = false, ranEdge = false } = {}) {
    const key = recordKeyOf(item);
    const label = item.releaseVersion || item.version || key;
    const atIso = new Date(now()).toISOString();
    store.stats.attempted += 1;
    store.stats.lastVersion = item.kind === 'component' ? label : (item.version || label);
    store.stats.lastAt = atIso;
    store.stats.lastTookMs = Number(res?.tookMs || 0);
    if (Array.isArray(res?.apiPaths) && res.apiPaths.length) store.stats.lastApiPaths = res.apiPaths.slice(0, 12);
    if (Array.isArray(res?.apiRequests) && res.apiRequests.length) store.stats.lastApiRequests = res.apiRequests.slice(0, 12);

    if (res && res.ok) {
      store.recorded[key] = {
        at: atIso,
        version: item.version,
        releaseVersion: item.releaseVersion,
        file: item.file,
        kind: item.kind,
        method: res.method || 'api-download1',
        apiPaths: Array.isArray(res.apiPaths) ? res.apiPaths.slice(0, 12) : [],
        apiRequests: Array.isArray(res.apiRequests) ? res.apiRequests.slice(0, 12) : [],
      };
      removePending(key);
      store.stats.succeeded += 1;
      store.stats.lastStatus = 'recorded';
      store.stats.lastReason = '';
      persist();
      const out = { version: item.version, key, status: 'recorded', at: atIso, method: res.method || 'api-download1' };
      notify(out);
      return out;
    }

    const reason = String(res?.reason || '后台批量记录未完成');
    store.stats.failed += 1;
    store.stats.lastStatus = 'failed';
    store.stats.lastReason = reason;
    const prev = (store.pendingQueue || []).find(x => recordKeyOf(x) === key);
    const attempts = fromPending ? Number((prev && prev.attempts) ?? item.attempts ?? 0) : 0;
    const keepAttempts = (res && (res.noToken || res.rateLimited)) ? attempts : attempts + 1;
    if (res?.sent && !res.rateLimited && !res.ok) {
      // 评审防重：请求已发出去但结果不明（如 5xx/超时），记入 ambiguous 并出队，跨启动永不重发。
      store.ambiguous = store.ambiguous || {};
      store.ambiguous[key] = { at: atIso, version: item.version, releaseVersion: item.releaseVersion, reason };
      removePending(key);
      persist();
    } else {
      // 2026-12-15：同上，不留待补记。
      void keepAttempts;
      removePending(key);
    }
    const out = { version: item.version, key, status: 'failed', reason, ranEdge, needsLogin: isLoginFailRes(res), rateLimited: !!res?.rateLimited, sent: !!res?.sent };
    notify(out);
    return out;
  }

  async function executeBatch(rawItems, { fromPending = false, acquire = !fromPending, respectCooldown = false, spacingMs = batchSpacingMs, maxBatch = MAX_BATCH_SIZE } = {}) {
    if (disposed) return { status: 'skipped', reason: '已停止', recorded: 0, cached: 0, failed: 0, results: [] };
    if (!isEnabled()) return { status: 'skipped', reason: '已关闭', recorded: 0, cached: 0, failed: 0, results: [] };
    const signOut = require('./w3-login-route').signOutSignal();
    const signedOut = () => isSignedOut(signOut);
    if (signedOut()) {
      for (const raw of (Array.isArray(rawItems) ? rawItems : [])) removePending(recordKeyOf(normalizeTarget(raw)));
      persist();
      return { status: 'pending', reason: '已退出 w3 登录，自动登录已暂停', recorded: 0, cached: 0, failed: 0, results: [] };
    }
    const limit = Math.max(1, Math.min(MAX_BATCH_SIZE, Number(maxBatch) || MAX_BATCH_SIZE));
    // 2026-12-17：本批跑完（非退出中断）还留在待补记里的条目＝没发出去（限流熔断、整场没登上等）：清掉并算失败，
    // 不留残余误报「待补记」、不占队列。Hub 退出中断的保留，下次启动补记这批用户亲手下载的记账。
    const dropUnsent = list => {
      if (disposed) return 0;
      let n = 0;
      for (const item of list) {
        const k = recordKeyOf(item);
        if ((store.pendingQueue || []).some(x => recordKeyOf(x) === k)) { removePending(k); n += 1; }
      }
      if (n) persist();
      return n;
    };
    const seen = new Set();
    const cachedResults = [];
    const todo = [];
    for (const raw of (Array.isArray(rawItems) ? rawItems : [])) {
      const item = normalizeTarget(raw);
      const key = recordKeyOf(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!item.force && isRecorded(item)) {
        removePending(key);
        const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
        cachedResults.push(rec);
        continue;
      }
      if (!item.force && isAmbiguous(item)) {
        removePending(key);
        cachedResults.push({ version: item.version, key, status: 'ambiguous', at: store.ambiguous[key].at, sent: true });
        continue;
      }
      if (todo.length < limit) todo.push({ ...item, queuedAt: raw.queuedAt || now(), attempts: Number(raw.attempts || 0) });
    }
    if (!todo.length) {
      if (cachedResults.length) persist();
      return { status: 'recorded', recorded: 0, cached: cachedResults.length, failed: 0, ranEdge: false, results: cachedResults };
    }

    // 统一补齐 pageUrl（只解析一次）。
    let sharedPageUrl = todo.find(x => x.pageUrl)?.pageUrl || '';
    if (!sharedPageUrl && fetchImpl) {
      sharedPageUrl = await openxSource.resolveDownloadPageUrl({ fetchImpl, env, now });
    }
    for (const item of todo) {
      if (!item.pageUrl) item.pageUrl = sharedPageUrl;
    }

    const apiItems = todo.filter(x => x.pageUrl && x.releaseId != null && x.packageId != null);
    const otherItems = todo.filter(x => !x.pageUrl || x.releaseId == null || x.packageId == null);

    // 未启用批量 Edge 会话（例如旧单测只注入了单条 runSession）时，保持原有逐条调用语义。
    if (!useBatchSession) {
      const out = [...cachedResults];
      let recorded = 0;
      let failed = 0;
      let ranEdge = false;
      let needsLogin = false;
      const effectiveAcquire = acquire && !((fromPending || respectCooldown || isInLongCooldown()) && isInEdgeCooldown());
      for (const item of todo) {
        if (disposed || !isEnabled() || signedOut()) break;
        const r = await executeRecord(item, { fromPending, acquire: effectiveAcquire });
        out.push(r);
        if (r.status === 'recorded') recorded += 1;
        else if (r.status === 'failed') {
          failed += 1;
          if (r.ranEdge) ranEdge = true;
          if (r.needsLogin) needsLogin = true;
          if (effectiveAcquire && r.ranEdge) break;
        }
      }
      const unsent = dropUnsent(todo);
      failed += unsent;
      return { status: recorded > 0 || (failed === 0 && cachedResults.length > 0) ? 'recorded' : ((disposed || !isEnabled()) ? 'skipped' : 'failed'),
        recorded, cached: cachedResults.length, failed, unsent, ranEdge, needsLogin, results: out };
    }

    const settled = new Map();
    const results = [...cachedResults];
    let recorded = 0;
    let failed = 0;
    let ranEdge = false;
    let needsLogin = false;
    let rateLimited = false;
    let remaining = apiItems.slice();

    activeAbort = new AbortController();
    const signal = signOut ? AbortSignal.any([activeAbort.signal, signOut]) : activeAbort.signal;
    const tokenFetch = tokenFetchImpl || fetchImpl || defaultFetch();
    const stepMs = Math.max(0, Math.min(5000, Number(spacingMs) || 0));

    try {
      let token = String((typeof getToken === 'function' && getToken()) || '');
      if (token && typeof tokenFetch === 'function' && remaining.length && !((fromPending || respectCooldown) && isInEdgeCooldown())) {
        const nextRemaining = [];
        let tokenBroken = false;
        let consecutiveTokenErrs = 0;
        for (let i = 0; i < remaining.length; i += 1) {
          if (signedOut()) break;
          const item = remaining[i];
          if (disposed || !isEnabled() || signal.aborted || tokenBroken) { nextRemaining.push(item); continue; }
          if (i > 0 && stepMs > 0) {
            await delayAbortable(stepMs, signal);
            if (disposed || !isEnabled() || signal.aborted) { nextRemaining.push(item); continue; }
          }
          if (signedOut()) break;
          const tStart = now();
          const t = await recordWithToken(item, { fetchImpl: tokenFetch, token, signal, signedOut })
            .catch(error => ({ ok: false, sent: true, reason: String((error && error.message) || error) }));
          if (disposed || !isEnabled()) {
            if (t.ok) {
              const out = settleBatchItem(item, { ok: true, method: t.method, viewRecorded: !!t.viewRecorded, apiPaths: [t.apiPath, t.viewApiPath].filter(Boolean), apiRequests: [t.apiReq, t.viewApiReq].filter(Boolean), tookMs: now() - tStart }, { fromPending, ranEdge: false });
              settled.set(recordKeyOf(item), out);
              results.push(out);
              recorded += 1;
            } else if (t.sent) {
              const out = settleBatchItem(item, { ok: false, sent: true, transient: false, reason: '退出时口令请求已发出但结果不明，不再重记', tookMs: now() - tStart }, { fromPending, ranEdge: false });
              settled.set(recordKeyOf(item), out);
              results.push(out);
              failed += 1;
            }
            nextRemaining.length = 0;
            break;
          }
          if (t.ok) {
            consecutiveTokenErrs = 0;
            const out = settleBatchItem(item, { ok: true, method: t.method, viewRecorded: !!t.viewRecorded, apiPaths: [t.apiPath, t.viewApiPath].filter(Boolean), apiRequests: [t.apiReq, t.viewApiReq].filter(Boolean), tookMs: now() - tStart }, { fromPending, ranEdge: false });
            settled.set(recordKeyOf(item), out);
            results.push(out);
            recorded += 1;
          } else if (t.unauth) {
            try { tokenCache.reject(token); clearToken(); } catch (_) {}
            token = '';
            tokenBroken = true;
            nextRemaining.push(item);
          } else if (t.rateLimited) {
            rateLimited = true;
            store.edgeFailAt = now();
            const out = settleBatchItem(item, { ok: false, rateLimited: true, transient: true, reason: t.reason, tookMs: now() - tStart }, { fromPending, ranEdge: false });
            settled.set(recordKeyOf(item), out);
            results.push(out);
            failed += 1;
            nextRemaining.length = 0;
            break;
          } else if (t.sent) {
            consecutiveTokenErrs += 1;
            const out = settleBatchItem(item, { ok: false, sent: true, transient: false, reason: '带登录口令记下载量结果不明，不再重记', tookMs: now() - tStart }, { fromPending, ranEdge: false });
            settled.set(recordKeyOf(item), out);
            results.push(out);
            failed += 1;
            if (consecutiveTokenErrs >= 2) { nextRemaining.length = 0; break; }
          } else {
            // is_login_w3 返回非 JSON / 网络异常：转 Edge。
            tokenBroken = true;
            nextRemaining.push(item);
          }
        }
        remaining = nextRemaining;
      }

      // 2. 剩余条目：在真正执行前再次复查开关与冷却状态（包括 7 天无账号长冷却），只拉起 1 次无头 Edge 批量记完。
      if (!disposed && isEnabled() && !signal.aborted && !signedOut() && !rateLimited && remaining.length) {
        const cooldownBlocked = (fromPending || respectCooldown || isInLongCooldown()) && isInEdgeCooldown();
        if (!acquire || cooldownBlocked) {
          for (const item of remaining) {
            const out = settleBatchItem(item, {
              ok: false,
              transient: true,
              noToken: true,
              reason: cooldownBlocked ? '记账器处于退避冷却期，稍后补记' : '等下次启动后补记',
              tookMs: 0,
            }, { fromPending, ranEdge: false });
            results.push(out);
            failed += 1;
          }
        } else {
          ranEdge = true;
          const anyRetried = remaining.some(x => Number(x.attempts || 0) >= 1);
          const batchStarted = now();
          let sessionRecorded = 0;
          const batchRes = await batchRunner(remaining, {
            env,
            logger,
            signal,
            timeoutMs: 0,
            loginGraceMs,
            spacingMs: stepMs,
            blankProfile: anyRetried,
            onItemResult: (item, itemRes) => {
              if ((disposed || !isEnabled() || signedOut()) && !itemRes.ok && !itemRes.sent && !itemRes.rateLimited) return;
              const out = settleBatchItem(item, itemRes, { fromPending, ranEdge: true });
              settled.set(recordKeyOf(item), out);
              results.push(out);
              if (out.status === 'recorded') { recorded += 1; sessionRecorded += 1; }
              else { failed += 1; }
            },
          }).catch(error => ({ ok: false, results: [], transient: true, reason: error && error.message ? error.message : String(error), tookMs: now() - batchStarted }));

          // 兼容单测注入的 runBatchSession（可能不调 onItemResult，而是直接返回 results 数组）。
          if (Array.isArray(batchRes?.results) && batchRes.results.length) {
            for (const itemRes of batchRes.results) {
              const key = itemRes.key || recordKeyOf(itemRes);
              if (!key || settled.has(key)) continue;
              const item = remaining.find(x => recordKeyOf(x) === key);
              if (!item) continue;
              if ((disposed || !isEnabled() || signedOut()) && !itemRes.ok && !itemRes.sent && !itemRes.rateLimited) continue;
              const out = settleBatchItem(item, itemRes, { fromPending, ranEdge: true });
              settled.set(key, out);
              results.push(out);
              if (out.status === 'recorded') { recorded += 1; sessionRecorded += 1; }
              else { failed += 1; }
            }
          }

          if (batchRes?.needsLogin) needsLogin = true;
          if (batchRes?.rateLimited) rateLimited = true;

          // 如果整场 Edge 会话一条都没发出去就失败（例如未登录 / 打开超时）：结算第 1 条计一次尝试，其余留队列不扣次数。
          const head = remaining.find(item => !settled.has(recordKeyOf(item)));
          if (head && (batchRes?.uncertain || (!disposed && isEnabled() && !signedOut() && sessionRecorded === 0 && settled.size === 0))) {
            const out = settleBatchItem(head, {
              ok: false,
              sent: !!batchRes?.sent,
              needsLogin: isLoginFailRes(batchRes),
              rateLimited: !!batchRes?.rateLimited,
              transient: batchRes?.transient !== false,
              reason: String(batchRes?.reason || '批量无头记录未完成'),
              tookMs: Number(batchRes?.tookMs || (now() - batchStarted)),
            }, { fromPending, ranEdge: true });
            results.push(out);
            failed += 1;
            if (isLoginFailRes(batchRes)) needsLogin = true;
          }

          if (sessionRecorded > 0) {
            store.edgeFailAt = 0;
            store.edgeLoginFails = 0;
            if (rateLimited) store.edgeFailAt = now();
          } else if (!disposed && isEnabled() && !signedOut()) {
            store.edgeFailAt = now();
            if (needsLogin || isLoginFailRes(batchRes)) {
              store.edgeLoginFails = (store.edgeLoginFails || 0) + 1;
            }
          }
          logger.info?.(`[openx-record] 批量内源下载记录完成：成功 ${sessionRecorded}/${remaining.length}${batchRes?.stoppedReason ? `（中止：${batchRes.stoppedReason}）` : ''}（${batchRes?.tookMs || (now() - batchStarted)}ms）`);
        }
      }
    } finally {
      activeAbort = null;
      // 无论正常完成还是中途退出，最终状态统一落盘一次。
      persist();
    }

    // 极少数缺附件 id 的项，按原有单条规则收尾（不阻塞批量主路径）。
    for (const item of otherItems) {
      if (disposed || !isEnabled() || signedOut() || needsLogin || rateLimited) break;
      const r = await executeRecord(item, { fromPending, acquire });
      results.push(r);
      if (r.status === 'recorded') recorded += 1;
      else if (r.status === 'failed') failed += 1;
    }

    const unsent = dropUnsent(todo);
    failed += unsent;
    const status = (recorded > 0 || (failed === 0 && cachedResults.length > 0))
      ? 'recorded'
      : ((disposed || !isEnabled()) ? 'skipped' : (signedOut() && !failed ? 'pending' : 'failed'));
    return { status, recorded, cached: cachedResults.length, failed, unsent, ranEdge, needsLogin, rateLimited, results };
  }

  // 同步预登记待补记项（供更新控制器在异步查索引前立刻把主版本落盘，防秒点重启丢失）。
  function enqueuePending(rawTarget) {
    if (disposed || !isEnabled()) return false;
    const item = normalizeTarget(rawTarget);
    const key = recordKeyOf(item);
    if (!key || isRecorded(item) || isAmbiguous(item)) return false;
    upsertPending({ ...item, queuedAt: now(), attempts: 0 }, { preserveMeta: true });
    persist();
    return true;
  }

  // 非阻塞入队：调用前立刻落盘 pending，确保用户秒点「立即重启」后新版仍能补记。
  function record(rawTarget) {
    if (disposed || !isEnabled()) {
      return Promise.resolve({ version: normVersion(rawTarget?.version || ''), status: 'skipped', reason: '已关闭' });
    }
    const item = normalizeTarget(rawTarget);
    const key = recordKeyOf(item);
    if (!key) return Promise.resolve({ version: '', key: '', status: 'skipped', reason: '无版本或发布标识' });
    if (!item.force && isRecorded(item)) {
      const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
      notify(rec);
      return Promise.resolve(rec);
    }
    if (!item.force && isAmbiguous(item)) return Promise.resolve({ ...statusFor(item), sent: true });
    upsertPending({ ...item, queuedAt: now(), attempts: 0 }, { preserveMeta: true });
    persist();
    const run = () => executeRecord(item, { fromPending: false });
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  // 批量非阻塞入队：单次无头 Edge 批量记完多版本（如跨版升级区间、历史分批补偿），避免反复启停浏览器。
  function recordBatch(rawTargets, { acquire = true, respectCooldown = false, spacingMs = batchSpacingMs, maxBatch = MAX_BATCH_SIZE } = {}) {
    if (disposed || !isEnabled()) {
      return Promise.resolve({ status: 'skipped', reason: '已关闭', recorded: 0, cached: 0, failed: 0, results: [] });
    }
    const list = Array.isArray(rawTargets) ? rawTargets : [];
    const seen = new Set();
    const normalized = [];
    const cachedResults = [];
    const room = Math.max(0, MAX_PENDING_QUEUE - (store.pendingQueue || []).length);
    let addedNew = 0;
    for (const raw of list) {
      const item = normalizeTarget(raw);
      const key = recordKeyOf(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (!item.force && isRecorded(item)) {
        const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
        cachedResults.push(rec);
        continue;
      }
      if (!item.force && isAmbiguous(item)) {
        cachedResults.push({ version: item.version, key, status: 'ambiguous', at: store.ambiguous[key].at, sent: true });
        continue;
      }
      const alreadyPending = (store.pendingQueue || []).some(x => recordKeyOf(x) === key);
      if (!alreadyPending && addedNew >= room) {
        continue; // 队列已满时不挤掉队列里原有未完成条目
      }
      if (!alreadyPending) addedNew += 1;
      normalized.push(item);
      upsertPending({ ...item, queuedAt: now(), attempts: 0 }, { preserveMeta: true });
    }
    if (!normalized.length) {
      return Promise.resolve({ status: 'recorded', recorded: 0, cached: cachedResults.length, failed: 0, ranEdge: false, results: cachedResults });
    }
    persist();
    const run = () => executeBatch(normalized, { fromPending: false, acquire, respectCooldown, spacingMs, maxBatch })
      .then(r => ({ ...r, cached: (r.cached || 0) + cachedResults.length, results: [...cachedResults, ...(r.results || [])] }));
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  // 2026-12-17（产品口径 12-17）：用户每点一次「检查更新」记 1 次项目浏览（type=1），不去重、不冷却合并。
  // 在记账队列里排队，与下载记账不并发开 Edge；不阻塞检查本身。失败静默，只记统计。
  // 还没轮到的浏览合并：排队期间又点了几次，到时在同一趟里一起记（每次点击仍各记 1 次），不为每次点击各开一个 Edge。
  let pendingViews = 0;
  let viewQueued = null;
  function recordView(rawTarget = {}) {
    if (disposed || !isEnabled()) return Promise.resolve({ status: 'skipped', reason: '已关闭' });
    pendingViews += 1;
    if (viewQueued) return viewQueued;
    const run = () => {
      viewQueued = null;
      const k = pendingViews;
      pendingViews = 0;
      return executeView(normalizeTarget({ ...rawTarget, kind: 'view' }), k);
    };
    const p = queue.then(run, run);
    viewQueued = p;
    queue = p.catch(() => {});
    return p;
  }
  async function executeView(item, k = 1) {
    if (disposed || !isEnabled()) return { status: 'skipped', reason: '已关闭' };
    const signOut = require('./w3-login-route').signOutSignal();
    const signedOut = () => isSignedOut(signOut);
    if (signedOut()) return { status: 'skipped', reason: '已退出 w3 登录，这次检查不计浏览' };
    let pageUrl = item.pageUrl;
    if (!pageUrl && fetchImpl) pageUrl = await openxSource.resolveDownloadPageUrl({ fetchImpl, env, now });
    const target = { ...item, pageUrl, releaseId: null, packageId: null };
    const viewPath = buildViewApiPath(target);
    const vs = store.viewStats = { attempted: 0, succeeded: 0, ...(store.viewStats || {}) };
    vs.attempted += k;
    let done = 0;
    const finish = (res, ranEdge) => {
      vs.lastAt = new Date(now()).toISOString();
      vs.lastMethod = res?.method || '';
      vs.succeeded += done;
      if (done > 0) { vs.lastStatus = done >= k ? 'recorded' : 'partial'; vs.lastReason = done >= k ? '' : `只记上 ${done}/${k} 次`; if (ranEdge) { store.edgeFailAt = 0; store.edgeLoginFails = 0; } }
      else {
        vs.lastStatus = 'failed'; vs.lastReason = String(res?.reason || '浏览记账未完成');
        if (ranEdge && isLoginFailRes(res)) { store.edgeFailAt = now(); store.edgeLoginFails = (store.edgeLoginFails || 0) + 1; }
      }
      persist();
      return { status: vs.lastStatus, count: done, wanted: k, method: vs.lastMethod, reason: vs.lastReason, ranEdge: !!ranEdge };
    };
    if (!viewPath) return finish({ ok: false, reason: '无项目名或项目编号' }, false);
    activeAbort = new AbortController();
    const signal = signOut ? AbortSignal.any([activeAbort.signal, signOut]) : activeAbort.signal;
    let res = null, ranEdge = false;
    try {
      const token = String((typeof getToken === 'function' && getToken()) || '');
      const tokenFetch = tokenFetchImpl || fetchImpl || defaultFetch();
      let tokenRejected = !token;
      if (token && typeof tokenFetch === 'function') {
        let origin = '';
        try { origin = new URL(openxConfig.api).origin; } catch (_) {}
        for (let i = 0; i < k && !signedOut(); i += 1) {
          const v = await recordViewWithToken({ fetchImpl: tokenFetch, origin, token, viewPath, signal, signedOut });
          if (v.ok) { done += 1; res = { ok: true, method: 'token-view' }; continue; }
          if (v.unauth && done === 0) { tokenRejected = true; try { tokenCache.reject(token); if (getToken() === token) clearToken(); } catch (_) {} }
          else res = { ok: done > 0, method: 'token-view', reason: '带登录口令计浏览未成功' };
          break;
        }
      }
      if (!res && tokenRejected && !signedOut() && !isInLongCooldown() && pageUrl) {
        ranEdge = true;
        res = await sessionRunner(target, { env, logger, signal, timeoutMs, loginGraceMs, viewOnly: true, viewCount: k });
        if (res && res.ok) done = Math.min(k, Math.max(1, Number(res.count) || 1));
      }
    } catch (error) {
      res = { ok: false, reason: (error && error.message) || String(error) };
    } finally {
      activeAbort = null;
    }
    return finish(res || { ok: false, reason: pageUrl ? '没有可用的内源登录' : '无可用内源下载页地址' }, ranEdge);
  }

  // 启动补记：若上次更新或组件下载后立即退出导致后台记录中断，延迟一段时间补记（支持单会话批量补完）。
  // 2026-12-15（公司要求，总负责人 #1713）：取消一切后台补记。待补记队列不再发出：老用户本机排着的条目（历史版本、跨版中间版本、
  // 静默下载、首次安装、组件补记，以及没记完的下载）升级后第一次调用就清空。只有用户亲手点下载、校验通过的那一次当场记 1 次下载 + 1 次浏览。
  // 2026-12-17：例外——本版起用户亲手下载（带 force 标记）、点「立即重启」时还没发出的下载记账，下次启动（默认 3 分钟后）补这一批；
  function resumePending({ delayMs = resumeDelayMs, acquire = true } = {}) {
    if (acquire === false && resumeTimer) return null;
    clearTimeout(resumeTimer);
    resumeTimer = null;
    const all = store.pendingQueue || [];
    const keep = all.filter(x => x && x.force && now() - Number(x.queuedAt || 0) <= PENDING_MAX_AGE_MS);
    if (keep.length !== all.length || (!keep.length && store.pending)) {
      store.pendingQueue = keep;
      syncPendingHead();
      persist();
    }
    if (!keep.length || disposed || !isEnabled() || acquire === false) return null;
    return new Promise(resolve => {
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        const drain = async () => {
          draining = true;
          try {
            let last = null;
            while (!disposed && isEnabled()) {
              const items = (store.pendingQueue || []).filter(x => x && x.force).slice(0, MAX_BATCH_SIZE).map(x => ({ ...x }));
              if (!items.length) break;
              last = await executeBatch(items, { fromPending: true, acquire: true });
              if (!last || last.needsLogin || last.rateLimited || last.status === 'pending' || last.status === 'skipped') break;
            }
            return last;
          } finally { draining = false; }
        };
        const q = queue.then(drain, drain);
        queue = q.catch(() => {});
        q.then(resolve, () => resolve(null));
      }, Math.max(0, Number(delayMs) || 0));
      resumeTimer.unref?.();
    });
  }
  // 以下是旧的后台补记实现，已不再被调用（保留只为不动批量记账的内部函数；下一版可整段删除）。
  // eslint-disable-next-line no-unused-vars
  function resumePendingLegacy({ delayMs = resumeDelayMs, acquire: wantEdge = true } = {}) {
    // 退避冷却中（常规 6 小时；连续 3 次确认未登录内源后 7 天长冷却）：这次启动补记不开 Edge。
    const acquire = !!wantEdge && !isInEdgeCooldown();
    clearTimeout(resumeTimer);
    resumeTimer = null;
    if (disposed || !isEnabled()) return null;
    const valid = [];
    for (const p of (store.pendingQueue || [])) {
      const key = recordKeyOf(p);
      if (!key || isRecorded(p)) continue;
      if (Number(p.attempts || 0) >= MAX_PENDING_ATTEMPTS || (now() - Number(p.queuedAt || 0) > PENDING_MAX_AGE_MS)) continue;
      valid.push(p);
    }
    if (valid.length !== (store.pendingQueue || []).length) {
      store.pendingQueue = valid;
      syncPendingHead();
      persist();
    }
    if (!valid.length) return null;
    const wait = Math.max(0, Number(delayMs) || 0);
    const task = new Promise(resolve => {
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        if (disposed || !isEnabled() || !store.pendingQueue.length) { resolve(null); return; }
        // 评审 Anti P2-3：队列快照在真正开始补记时（排到队了）再取，每条用队列里最新的那份（attempts 等），免得用旧快照重跑。
        const drain = async () => {
          draining = true;
          try {
            const snap = (store.pendingQueue || []).map(x => ({ ...x }));
            const batchable = snap.filter(x => x.releaseId != null && x.packageId != null);
            // 多条带附件编号的积压项：用单次无头 Edge 批量补完（最多 MAX_BATCH_SIZE 条），不再逐条开关 Edge。
            if (useBatchSession && batchable.length >= 2) {
              const batchRes = await executeBatch(batchable.slice(0, MAX_BATCH_SIZE), { fromPending: true, acquire, spacingMs: batchSpacingMs });
              const rest = snap.filter(x => x.releaseId == null || x.packageId == null);
              if (!batchRes.needsLogin && !batchRes.rateLimited && rest.length) {
                for (const cur of rest) {
                  if (disposed || !isEnabled()) break;
                  const latest = (store.pendingQueue || []).find(x => recordKeyOf(x) === recordKeyOf(cur));
                  if (!latest) continue;
                  await executeRecord({ ...latest }, { fromPending: true, acquire });
                }
              }
              return batchRes;
            }
            let last = null;
            const keys = snap.map(recordKeyOf);
            for (const k of keys) {
              if (disposed || !isEnabled()) break;
              const cur = (store.pendingQueue || []).find(x => recordKeyOf(x) === k);
              if (!cur) continue;
              last = await executeRecord({ ...cur }, { fromPending: true, acquire });
              // 启动补记一条没记上（多半是 Edge 没登上内源）：这一轮停下，其余的下次启动再补，免得连开十几次 Edge。
              if (last?.rateLimited || (acquire && last?.ranEdge && last.status === 'failed')) break;
            }
            return last;
          } finally { draining = false; }
        };
        const q = queue.then(drain, drain);
        queue = q.catch(() => {});
        q.then(resolve, () => resolve(null));
      }, wait);
      resumeTimer.unref?.();
    });
    return task;
  }

  function diagnostics() {
    return {
      active: isFeatureActive(),
      enabled: isEnabled(),
      recordedCount: Object.keys(store.recorded || {}).length,
      recordedVersions: Object.values(store.recorded || {}).map(r => r && r.version).filter(Boolean),
      pendingCount: (store.pendingQueue || []).length,
      reconciling: !!draining,
      pending: store.pending ? { version: store.pending.version || store.pending.releaseVersion, attempts: store.pending.attempts || 0, queuedAt: store.pending.queuedAt || 0 } : null,
      edgeLoginFails: store.edgeLoginFails || 0,
      inEdgeCooldown: isInEdgeCooldown(),
      stats: { ...store.stats },
      viewStats: { ...(store.viewStats || {}) },
    };
  }

  const unsubToken = cred && typeof cred.onToken === 'function'
    ? cred.onToken(() => {
      if (store.edgeLoginFails) { store.edgeLoginFails = 0; persist(); }
      if (!disposed && !draining && isEnabled() && (store.pendingQueue || []).length) void resumePending({ delayMs: 0, acquire: false });
    }) : null;

  function dispose() {
    disposed = true;
    try { unsubToken && unsubToken(); } catch (_) {}
    clearTimeout(resumeTimer);
    resumeTimer = null;
    try { activeAbort?.abort(); } catch (_) {}
    // 退出前同步落盘当前内存状态（确保批中已成功记录的版本不丢失）。
    persist();
    killAll();
  }

  return {
    isActive: isFeatureActive,
    isEnabled,
    setEnabled,
    isRecorded,
    isAmbiguous,
    isInEdgeCooldown,
    isInLongCooldown,
    statusFor,
    enqueuePending,
    record,
    recordBatch,
    recordView,
    resumePending,
    // 2026-12-06：w3 登录成功后调用——清掉因「没登录上」进入的 Edge 退避冷却，让已有待补记队列按正常节奏重试（不触发历史分批补记）。
    resetEdgeCooldown() { store.edgeFailAt = 0; store.edgeLoginFails = 0; persist(); },
    diagnostics,
    dispose,
    killAll,
  };
}

module.exports = {
  createOpenxDownloadRecorder,
  recordWithToken,
  recordViewWithToken,
  defaultRunSession,
  defaultRunBatchSession,
  buildApiRecordScript,
  buildViewRecordScript,
  buildViewApiPath,
  projectSlugFromPageUrl,
  buildLocateScript,
  sanitizeApiPath,
  isDownloadLikeUrl,
  recordKeyOf,
  killAll,
  RECORD_FILE,
  OFF_FLAG_FILE,
  MAX_PENDING_ATTEMPTS,
  MAX_PENDING_QUEUE,
  MAX_RECORDED_VERSIONS,
  MAX_BATCH_SIZE,
  DEFAULT_BATCH_SPACING_MS,
  EDGE_RETRY_AFTER_MS,
  EDGE_NO_ACCOUNT_COOLDOWN_MS,
  EDGE_LOGIN_FAIL_LONG_THRESHOLD,
};
