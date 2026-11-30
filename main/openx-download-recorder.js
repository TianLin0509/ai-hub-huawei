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
const MAX_RECORDED_VERSIONS = 200;
const MAX_PENDING_ATTEMPTS = 3;
// 2026-11-30：每个真实下载过的版本各记一次——队列放宽到 12 个版本、30 天；在 Edge 里没记上计一次，最多 3 次（两次之间至少隔 6 小时）。
const MAX_PENDING_QUEUE = 12;
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// 启动补记：启动 3 分钟后在无头 Edge 的内源下载页里逐条补记；有一条没记上就停，其余下次启动再补。
const DEFAULT_RESUME_DELAY_MS = 3 * 60 * 1000;
const EDGE_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 90000;
const DEFAULT_LOGIN_GRACE_MS = 45000;
const START_WAIT_MS = 45000;
const ERROR_PAGE_MS = 8000;
const ERROR_PAGE_RETRIES = 1;
const MAX_PAGES = 10;

const delay = ms => new Promise(resolve => { const t = setTimeout(resolve, ms); t.unref?.(); });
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
    pending: null,
    pendingQueue: [],
    // 上一次在 Edge 下载页记账没成的时间：6 小时内的启动补记不再开 Edge（评审 Anti 建议 #2：跨重启退避）。
    edgeFailAt: 0,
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
      pending: pq[0] || null,
      pendingQueue: pq,
      edgeFailAt: Number(raw.edgeFailAt) || 0,
      stats: { ...base.stats, ...(raw.stats && typeof raw.stats === 'object' ? raw.stats : {}) },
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
    const next = { ...data, recorded: pruneRecorded(data.recorded) };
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
    if (/\/visitopenxrecord\/|\/index\/admin\//i.test(p)) return false;
    if (targetFile && p.includes(String(targetFile).toLowerCase())) return true;
    if (host.startsWith('file.') || p.includes('/openx-file/')) return true;
    if (/\.(?:gz|exe|zip|7z|msi|bin)(?:$|\?)/i.test(p)) return true;
    if (/\/openxApi\/.*(?:download|record|count|binary|attach)/i.test(p)) return true;
    return false;
  } catch (_) {
    return false;
  }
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
function buildApiRecordScript(target = {}) {
  const payload = JSON.stringify({
    projectId: target.projectId != null ? Number(target.projectId) : null,
    releaseId: target.releaseId != null ? String(target.releaseId) : '',
    releaseVersion: String(target.releaseVersion || '').trim(),
    packageId: target.packageId != null ? String(target.packageId) : '',
    urlSource: target.urlSource != null ? Number(target.urlSource) : null,
  });
  // 2026-11-29（任务书 A）：内源 11-28 起这三个接口只带 Cookie 回 401，必须带 Authorization: Bearer <localStorage 里的 token>。
  return `(async () => {
    const cfg = ${payload};
    if (!cfg.releaseId || !cfg.packageId) return { ok: false, reason: 'missing-ids' };
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    const auth = token ? { Authorization: 'Bearer ' + token } : {};
    const done = r => (token && r && typeof r === 'object' ? { ...r, token } : r);
    try {
      const authRes = await fetch('/openxApi/common/is_login_w3', { headers: auth, credentials: 'include', cache: 'no-store' });
      if (authRes && (authRes.status === 401 || authRes.status === 403)) {
        return { ok: false, needsLogin: true, reason: 'is_login_w3-http-' + authRes.status };
      }
      if (authRes && authRes.ok) {
        const ab = await authRes.json().catch(() => null);
        if (ab && (String(ab.code) === '401' || ab.data === false)) {
          return { ok: false, needsLogin: true, reason: 'is_login_w3-unauth' };
        }
      }
    } catch (_) {}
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
        const j = await r.json().catch(() => null);
        if (r.ok && j && (String(j.code) === '0' || j.code === 200)) {
          return done({
            ok: true,
            method: 'api-log1',
            apiPath: '/openxApi/report/project_version_download/log1',
            apiReq: 'POST /openxApi/report/project_version_download/log1',
          });
        }
        return { ok: false, sent: true, reason: 'api-log1-failed-' + (r ? r.status : 0) };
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
        return done({ ok: true, method: 'api-download1', ...info });
      }
      if (r.ok) {
        const ct = String(r.headers.get('content-type') || '').toLowerCase();
        const disp = String(r.headers.get('content-disposition') || '').toLowerCase();
        if (disp.includes('attachment') || (!ct.includes('json') && !ct.includes('text/html'))) {
          ac.abort();
          return done({ ok: true, method: 'api-download1', ...info });
        }
        if (ct.includes('json')) {
          const body = await r.json().catch(() => null);
          if (body && (String(body.code) === '0' || body.code === 200)) {
            return done({ ok: true, method: 'api-download1', ...info });
          }
          if (body && /^(401|403)$/.test(String(body.code))) return { ok: false, needsLogin: true, reason: 'api-download1-unauth' };
          return { ok: false, sent: true, reason: 'api-download1-code-' + (body ? body.code : 'invalid') };
        }
        ac.abort();
        return { ok: false, sent: true, reason: 'api-download1-html' };
      }
      ac.abort();
      if (r.status === 401 || r.status === 403) return { ok: false, needsLogin: true, reason: 'api-download1-http-' + r.status };
      return { ok: false, sent: true, reason: 'api-download1-http-' + r.status };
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
} = {}) {
  const started = Date.now();
  const pageUrl = String(target.pageUrl || '').trim();
  if (!pageUrl) return { ok: false, reason: '无可用内源下载页地址', transient: false, tookMs: 0 };
  let targetHost = '';
  try { targetHost = new URL(pageUrl).host.toLowerCase(); }
  catch (_) { return { ok: false, reason: '内源下载页地址无效', transient: false, tookMs: 0 }; }
  if (!findEdgeFn(env)) return { ok: false, reason: '本机没有找到 Edge', transient: false, tookMs: 0 };

  let edge = null;
  let cdp = null;
  let loginCopy = null;
  const observedApi = new Set();
  const observedReq = new Set();
  const inflightApi = new Set();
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
      if (clickAt) {
        const apiPath = sanitizeApiPath(u);
        if (apiPath) {
          const verb = String(p.request?.method || 'GET').toUpperCase();
          observedApi.add(apiPath);
          observedReq.add(`${verb} ${apiPath}`);
          if (p.requestId) inflightApi.add(p.requestId);
        }
        if (isDownloadLikeUrl(u, target.file)) postClickDownloadHit = true;
      }
      return;
    }
    if (msg.method === 'Network.responseReceived') {
      const headers = p.response?.headers || {};
      const disp = String(headers['content-disposition'] || headers['Content-Disposition'] || '');
      if (clickAt && /attachment/i.test(disp)) postClickDownloadHit = true;
      return;
    }
    if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') {
      if (p.requestId) inflightApi.delete(p.requestId);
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
        const list = await (await fetch(`http://127.0.0.1:${edge.port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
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

    const nav = await cdp.send('Page.navigate', { url: pageUrl });
    let lastNetError = netCode(nav?.result?.errorText);
    let st = {};
    let loginSince = 0;
    let anonSince = 0;
    let clickedLogin = false;
    let errorSince = 0;
    let renav = 0;
    let ready = false;
    let failReason = '';
    const canTryApi = target.releaseId != null && target.packageId != null;
    let apiTried = false;

    // 1. 等单点登录就绪；拿到实名登录态后优先走同源轻量接口（零大文件流量、不受分页与加载遮罩影响），
    //    若缺少附件标识或接口未确认，再等下载页列表就绪且加载遮罩消失后走 DOM 点击兜底。
    while (Date.now() < deadline && !ready) {
      await delay(pollMs);
      if (signal?.aborted) { failReason = '已取消'; break; }
      if (cdp.closed || edge.closed) { failReason = '和无头 Edge 的连接断了'; break; }
      const ev = await cdp.send('Runtime.evaluate', { expression: AUTH_PAGE_STATE_SCRIPT, returnByValue: true, awaitPromise: true });
      st = ev?.result?.result?.value || {};
      if (st.errorPage) {
        if (st.netError) lastNetError = st.netError;
        errorSince = errorSince || Date.now();
        if (Date.now() - errorSince < ERROR_PAGE_MS) continue;
        if (renav < ERROR_PAGE_RETRIES) {
          renav += 1; errorSince = 0;
          await cdp.send('Page.navigate', { url: pageUrl });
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
          break;
        }
        continue;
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
          return {
            ok: true,
            method: apiRes.method || 'api-download1',
            matchedText: target.packageTag || target.file || '',
            downloadTriggered: true,
            apiPaths: [...observedApi].slice(0, 12),
            apiRequests: [...observedReq].slice(0, 12),
            loginCopy,
            tookMs: Date.now() - started,
          };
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

    return {
      ok: true,
      method: 'dom-click',
      matchedText: located.matchedText || '',
      downloadTriggered: dlEvents.length > 0 || postClickDownloadHit,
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

function defaultFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') return (...args) => electron.net.fetch(...args);
  } catch (_) {}
  return globalThis.fetch;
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
async function recordWithTokenOnce(target, { fetchImpl, token, signal = null, timeoutMs = 15000, site = '' } = {}, mark = { sent: false }) {
  let origin = '';
  try { origin = new URL(site || openxConfig.api).origin; } catch (_) {}
  if (!origin || !token || typeof fetchImpl !== 'function') return { ok: false, reason: '没有口令或网络' };
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const auth = { Authorization: 'Bearer ' + token };
  const call = (p, init = {}) => fetchImpl(origin + p, { cache: 'no-store', ...init, headers: { ...auth, ...(init.headers || {}) }, signal: ac.signal });
  const readJson = async r => { try { return JSON.parse(String(await r.text()).trim()); } catch (_) { return null; } };
  const header = (r, name) => String((r && r.headers && typeof r.headers.get === 'function' && r.headers.get(name)) || '').toLowerCase();
  try {
    const a = await call('/openxApi/common/is_login_w3', { redirect: 'error' });
    const ab = await readJson(a);
    if (tokenCache.isUnauth(a.status, ab) || (ab && ab.data === false)) return { ok: false, unauth: true };
    // 审查 #5：必须是内源自己的 JSON 且 code 为 0 才往下记（公司网关的 200 确认页、跳转等不算登录有效，退回 Edge 那条路）。
    if (!a.ok || !ab || (String(ab.code) !== '0' && ab.code !== 200)) return { ok: false, reason: 'token-login-check-failed' };
    if (target.urlSource != null && Number(target.urlSource) === 0 && target.projectId) {
      mark.sent = true;
      const r = await call(LOG1_PATH, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ version: String(target.releaseVersion || ''), releaseId: Number(target.releaseId), packageId: Number(target.packageId), projectId: Number(target.projectId) }) });
      const j = await readJson(r);
      if (tokenCache.isUnauth(r.status, j)) return { ok: false, unauth: true };
      if (r.ok && j && (String(j.code) === '0' || j.code === 200)) return { ok: true, method: 'token-log1', apiPath: LOG1_PATH, apiReq: 'POST ' + LOG1_PATH };
      return { ok: false, reason: 'token-log1-failed-' + r.status };
    }
    const url = `${DOWNLOAD1_PATH}?releaseId=${encodeURIComponent(target.releaseId)}&packageId=${encodeURIComponent(target.packageId)}`;
    const okOut = { ok: true, method: 'token-download1', apiPath: DOWNLOAD1_PATH, apiReq: 'GET ' + DOWNLOAD1_PATH };
    let r;
    mark.sent = true;
    try { r = await call(url, { redirect: 'manual' }); }
    catch (error) {
      // 2026-11-29 m7 端到端发现、本机 Electron 探针证实：Electron net.fetch 在 redirect:'manual' 下收到 302 不回响应、而是抛
      // 「Redirect was cancelled」——这时请求已到内源、下载量已记上。原来当成失败，退回 Edge 又记一次（重复记账）。
      if (!ac.signal.aborted && /redirect was cancelled/i.test(String((error && error.message) || error))) return okOut;
      throw error;
    }
    // 停在跳转（浏览器语义是 opaqueredirect，Node / Electron 拿到 3xx）就是记上了，不往下取文件。
    if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) { ac.abort(); return okOut; }
    if (r.status === 401 || r.status === 403) { ac.abort(); return { ok: false, unauth: true }; }
    if (r.ok) {
      const ct = header(r, 'content-type');
      const disp = header(r, 'content-disposition');
      if (disp.includes('attachment') || (!ct.includes('json') && !ct.includes('text/html'))) { ac.abort(); return okOut; }
      if (ct.includes('json')) {
        const body = await readJson(r);
        if (body && (String(body.code) === '0' || body.code === 200)) return okOut;
        if (tokenCache.isUnauth(r.status, body)) return { ok: false, unauth: true };
        return { ok: false, reason: 'token-download1-code-' + (body ? String(body.code).slice(0, 8) : 'invalid') };
      }
      ac.abort();
      return { ok: false, reason: 'token-download1-html' };
    }
    ac.abort();
    return { ok: false, reason: 'token-download1-http-' + r.status };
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
  const cred = credential !== undefined ? credential : (hasInjectedRunner ? null : require('./openx-credential').sharedCredential());
  const sessionRunner = hasInjectedRunner ? runSession : defaultRunSession;

  let store = stateFile ? loadStore(stateFile) : emptyStore();
  let queue = Promise.resolve();
  let resumeTimer = null;
  let activeAbort = null;
  let disposed = false;
  let draining = false;

  const isFeatureActive = () => {
    if (env.AI_HUB_OPENX_RECORD === '0') return false;
    return hasInjectedRunner || openxSource.active(env);
  };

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
  const upsertPending = entry => {
    const key = recordKeyOf(entry);
    if (!key) return;
    const idx = (store.pendingQueue || []).findIndex(x => recordKeyOf(x) === key);
    if (idx >= 0) store.pendingQueue[idx] = entry;
    else store.pendingQueue.push(entry);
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

  function statusFor(targetOrVersion) {
    const key = recordKeyOf(targetOrVersion);
    if (!key) return null;
    if (store.recorded && store.recorded[key]) {
      return { version: typeof targetOrVersion === 'string' ? normVersion(targetOrVersion) : (targetOrVersion.version || key), key, status: 'recorded', at: store.recorded[key].at, cached: true };
    }
    const p = (store.pendingQueue || []).find(x => recordKeyOf(x) === key);
    if (p) {
      return { version: p.version || key, key, status: 'pending', at: new Date(p.queuedAt || now()).toISOString() };
    }
    return null;
  }

  function normalizeTarget(raw = {}) {
    const kind = String(raw.kind || 'update').trim();
    const version = normVersion(raw.version || (kind === 'component' ? '' : raw.releaseVersion) || '');
    const releaseVersion = String(raw.releaseVersion || (version ? `v${version}` : '')).trim();
    const projectName = String(raw.projectName || openxSource.projectName() || '').trim();
    const pageUrl = String(raw.pageUrl || (projectName ? openxSource.downloadPageUrl(projectName) : '') || openxSource.downloadPageUrl() || '').trim();
    return {
      version,
      projectId: raw.projectId != null ? raw.projectId : (openxSource.PROJECT_ID || null),
      releaseId: raw.releaseId != null ? raw.releaseId : null,
      releaseVersion,
      packageId: raw.packageId != null ? raw.packageId : null,
      packageTag: String(raw.packageTag || '').trim(),
      urlSource: raw.urlSource != null ? raw.urlSource : null,
      file: String(raw.file || '').trim(),
      projectName,
      pageUrl,
      kind,
    };
  }

  // acquire：是否允许开无头 Edge 记账。新的下载要；启动补记（启动 3 分钟后）也要——
  async function executeRecord(item, { fromPending = false, acquire = !fromPending } = {}) {
    const key = recordKeyOf(item);
    const label = item.releaseVersion || item.version || key;
    if (disposed) return { version: item.version, key, status: 'skipped', reason: '已停止' };
    if (!isEnabled()) return { version: item.version, key, status: 'skipped', reason: '已关闭' };
    if (!key) return { version: '', key: '', status: 'skipped', reason: '无版本或发布标识' };
    if (isRecorded(item)) {
      removePending(key);
      persist();
      const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
      notify(rec);
      return rec;
    }

    // 解析下载页地址：优先用已保存的 pageUrl，否则从匿名 by_project_id 现取 data.name。
    let pageUrl = item.pageUrl;
    if (!pageUrl && fetchImpl) {
      pageUrl = await openxSource.resolveDownloadPageUrl({ fetchImpl, env, now });
    }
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

    const attempts = fromPending ? Number(item.attempts || 0) : 0;
    const nextPending = { ...item, pageUrl, queuedAt: item.queuedAt || now(), attempts };
    upsertPending(nextPending);
    persist();
    notify({ version: item.version, key, status: 'pending', at: new Date(now()).toISOString() });

    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    let res;
    // 所以记账改为在无头 Edge 的内源下载页里调接口（defaultRunSession → buildApiRecordScript，11-28 前成功的就是这条路）。
    let ranEdge = false;
    const hasIds = item.releaseId != null && item.packageId != null;
    const tokenFetch = tokenFetchImpl || fetchImpl || defaultFetch();
    const startedAt = now();
    const token = hasIds ? String((typeof getToken === 'function' && getToken()) || '') : '';
    let tokenFail = null;
    if (token && typeof tokenFetch === 'function') {
      const t = await recordWithToken(item, { fetchImpl: tokenFetch, token, signal }).catch(error => ({ ok: false, sent: true, reason: String((error && error.message) || error) }));
      if (t.ok) res = { ok: true, method: t.method, apiPaths: [t.apiPath], apiRequests: [t.apiReq], tookMs: now() - startedAt };
      else {
        tokenFail = t;
        if (t.unauth) { try { tokenCache.reject(token); clearToken(); } catch (_) {} }
      }
    }
    // 评审 Claude P2-3：记账请求已经发出去的失败可能其实已记上，这次不退回 Edge（防重复记），下次再补。
    const sentAmbiguous = !!(tokenFail && !tokenFail.unauth && tokenFail.sent);
    if (!res && cred) {
      if (sentAmbiguous) res = { ok: false, transient: true, tookMs: now() - startedAt, reason: '带登录口令记下载量没成，稍后补记' };
      else if (!acquire) res = { ok: false, transient: true, noToken: true, tookMs: now() - startedAt, reason: '等下次启动后补记' };
      // 评审 Claude P2-6 / Codex P2-4：没有附件 id 的待补记不在下载页上点（会真的下大文件），等下次真正下载时再记。
      // 评审 Anti 建议 #3：计一次失败次数，3 次后出队，不占坑 30 天。
      else if (!hasIds && fromPending) res = { ok: false, transient: true, tookMs: now() - startedAt, reason: '缺少附件编号，等下次真正下载时再记' };
    }
    try {
      // 没有附件 id（只能在下载页上点）或测试注入的会话：走无头 Edge 下载页会话；上一次没记上时这次用全新空白配置。
      if (!res) {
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
      return { version: item.version, key, status: 'skipped', reason: '进程退出待下次补记' };
    }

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
      if (ranEdge) store.edgeFailAt = 0;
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
    const nextAttempts = res && res.noToken ? attempts : attempts + 1;
    if (res?.transient !== false && nextAttempts < MAX_PENDING_ATTEMPTS && !disposed) {
      upsertPending({ ...nextPending, attempts: nextAttempts });
    } else {
      removePending(key);
    }
    if (ranEdge) store.edgeFailAt = now();
    persist();
    logger.warn?.(`[openx-record] 后台计入内源下载未完成（不影响本次更新）${label}：${reason}`);
    const out = { version: item.version, key, status: 'failed', reason, ranEdge };
    notify(out);
    return out;
  }

  // 非阻塞入队：调用前立刻落盘 pending，确保用户秒点「立即重启」后新版仍能补记。
  function record(rawTarget) {
    if (disposed || !isEnabled()) {
      return Promise.resolve({ version: normVersion(rawTarget?.version || ''), status: 'skipped', reason: '已关闭' });
    }
    const item = normalizeTarget(rawTarget);
    const key = recordKeyOf(item);
    if (!key) return Promise.resolve({ version: '', key: '', status: 'skipped', reason: '无版本或发布标识' });
    if (isRecorded(item)) {
      const rec = { version: item.version, key, status: 'recorded', at: store.recorded[key].at, cached: true };
      notify(rec);
      return Promise.resolve(rec);
    }
    upsertPending({ ...item, queuedAt: now(), attempts: 0 });
    persist();
    const run = () => executeRecord(item, { fromPending: false });
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  // 启动补记：若上次更新或组件下载后立即退出导致后台记录中断，延迟一段时间逐条补记。
  function resumePending({ delayMs = resumeDelayMs, acquire: wantEdge = true } = {}) {
    const acquire = !!wantEdge && !(store.edgeFailAt && now() - store.edgeFailAt < EDGE_RETRY_AFTER_MS);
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
          let last = null;
          const keys = (store.pendingQueue || []).map(recordKeyOf);
          for (const k of keys) {
            if (disposed || !isEnabled()) break;
            const cur = (store.pendingQueue || []).find(x => recordKeyOf(x) === k);
            if (!cur) continue;
            last = await executeRecord({ ...cur }, { fromPending: true, acquire });
            // 启动补记一条没记上（多半是 Edge 没登上内源）：这一轮停下，其余的下次启动再补，免得连开十几次 Edge。
            if (acquire && last && last.ranEdge && last.status === 'failed') break;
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
      pending: store.pending ? { version: store.pending.version || store.pending.releaseVersion, attempts: store.pending.attempts || 0, queuedAt: store.pending.queuedAt || 0 } : null,
      stats: { ...store.stats },
    };
  }

  const unsubToken = cred && typeof cred.onToken === 'function'
    ? cred.onToken(() => { if (!disposed && !draining && isEnabled() && (store.pendingQueue || []).length) void resumePending({ delayMs: 0, acquire: false }); }) : null;

  function dispose() {
    disposed = true;
    try { unsubToken && unsubToken(); } catch (_) {}
    clearTimeout(resumeTimer);
    resumeTimer = null;
    try { activeAbort?.abort(); } catch (_) {}
    killAll();
  }

  return {
    isActive: isFeatureActive,
    isEnabled,
    setEnabled,
    isRecorded,
    statusFor,
    record,
    resumePending,
    diagnostics,
    dispose,
    killAll,
  };
}

module.exports = {
  createOpenxDownloadRecorder,
  recordWithToken,
  defaultRunSession,
  buildApiRecordScript,
  buildLocateScript,
  sanitizeApiPath,
  isDownloadLikeUrl,
  recordKeyOf,
  killAll,
  RECORD_FILE,
  OFF_FLAG_FILE,
  MAX_PENDING_ATTEMPTS,
};
