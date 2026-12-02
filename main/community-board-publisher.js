'use strict';
// 社区只读黑板发布器（2026-11-28，仅在维护人黄区收件机本机运行）：
// 每小时用本机 Edge 的内源登录态把全局榜单原地更新到 OpenX 的 community-board 发布描述里，供绿区匿名读取。
const openxConfig = require('../core/app-update/openx-config');
const capture = require('./company-edge-capture');
const { findEdge } = require('./edge-headless');
const { BOARD_RELEASE_NAME, cleanBoardReleaseId, boardSignature, serializeBoard, serializeBoardJson } = require('../core/community/openx-board');

const FIRST_DELAY_MS = 3 * 60 * 1000;
const PERIOD_MS = 60 * 60 * 1000;
const UNCHANGED_MAX_MS = 2 * 60 * 60 * 1000;
const EDGE_TIMEOUT_MS = 45000;

function buildPublishScript({ boardReleaseId, projectId, description }) {
  const cfg = JSON.stringify({
    id: Number(boardReleaseId),
    projectId: Number(projectId),
    expectedVersion: BOARD_RELEASE_NAME,
    description: String(description || ''),
  });
  return `(async () => {
    const cfg = ${cfg};
    let token = '';
    try { token = localStorage.getItem('token') || sessionStorage.getItem('token') || ''; } catch (_) {}
    if (!token) return { needsLogin: true, reason: 'no-token' };
    const H = { Authorization: 'Bearer ' + token };
    const detail = async () => {
      const r = await fetch('/openxApi/project/version/release/query/by_id?id=' + encodeURIComponent(cfg.id),
        { headers: H, cache: 'no-store' });
      const j = await r.json();
      return { code: String(j && j.code), data: (j && j.data) || null };
    };
    const d = await detail();
    if (d.code === '401' || d.code === '403') return { needsLogin: true, reason: 'auth-' + d.code };
    if (d.code !== '0' || !d.data) return { ok: false, stage: 'read', code: d.code };
    if (String(d.data.version || '').trim() !== cfg.expectedVersion) {
      return { ok: false, stage: 'guard', actualVersion: String(d.data.version || '') };
    }
    if (String(d.data.description || '') === cfg.description) return { ok: true, unchanged: true };
    const pk = (d.data.binaryPackages || []).map(p => { const { file, ...o } = p; return o; });
    const body = {
      id: cfg.id,
      version: d.data.version,
      description: cfg.description,
      lifeCycle: d.data.lifeCycle || '',
      versionCode: d.data.versionCode || undefined,
      projectId: cfg.projectId,
      sourcePackages: d.data.sourcePackages || [],
      binaryPackages: pk,
      swbomPackage: d.data.swbomPackage || null,
      reportPackage: d.data.reportPackage || null,
      mainComponents: d.data.mainComponents || [],
    };
    const r = await fetch('/openxApi/project/version/release/edit', {
      method: 'POST',
      headers: { ...H, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j || String(j.code) !== '0') return { ok: false, stage: 'edit', http: r.status, code: j && j.code };
    const verify = await detail();
    if (verify.code !== '0' || !verify.data || String(verify.data.description || '') !== cfg.description) {
      return { ok: false, stage: 'verify', code: verify.code };
    }
    return { ok: true, verified: true };
  })()`;
}

function defaultNetFetch() {
  try { const e = require('electron'); if (e && e.net && typeof e.net.fetch === 'function') return (...a) => e.net.fetch(...a); } catch (_) {}
  return globalThis.fetch;
}
// 复审 Codex R04：外面的 signal（暂停 / 停止）和本次超时合成一个中止信号，交给沙盒里的每个 fetch；每发一个请求（读详情、改发布）前都先看是否已中止，
// 超时到点真正中止在途请求并清理定时器。
async function runScriptWithToken(script, { token, origin, fetchImpl, timeoutMs = EDGE_TIMEOUT_MS, signal = null }) {
  const vm = require('vm');
  const ctl = new AbortController();
  const onAbort = () => ctl.abort();
  if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  let timer = null;
  const store = { getItem: k => (k === 'token' ? token : null) };
  const ctx = {
    localStorage: store, sessionStorage: { getItem: () => null }, AbortSignal,
    fetch: (p, init = {}) => {
      if (ctl.signal.aborted) return Promise.reject(new Error('发布已取消'));
      const url = new URL(String(p), origin);
      if (url.origin !== origin) return Promise.reject(new Error('只允许发往内源站点'));
      return fetchImpl(url.href, { ...init, signal: ctl.signal, redirect: 'error', cache: 'no-store' });
    },
  };
  try {
    if (ctl.signal.aborted) throw new Error('发布已取消');
    return await Promise.race([vm.runInNewContext(script, ctx, { timeout: 1000 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => { ctl.abort(); reject(new Error('发布脚本超时')); }, timeoutMs); timer.unref?.();
        ctl.signal.addEventListener('abort', () => reject(new Error('发布已取消')), { once: true });
      })]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}
function abortWait(signal) {
  return new Promise(resolve => { if (signal.aborted) resolve(null); else signal.addEventListener('abort', () => resolve(null), { once: true }); });
}

function createBoardPublisher({
  host,
  receiverAddress = null,
  openx = openxConfig,
  runInEdge = null,
  findEdgeFn = findEdge,
  credential = undefined,
  fetchImpl = null,
  now = Date.now,
  timers = { setTimeout, clearTimeout },
  logger = console,
  firstDelayMs = FIRST_DELAY_MS,
  periodMs = PERIOD_MS,
  unchangedMaxMs = UNCHANGED_MAX_MS,
  timeoutMs = EDGE_TIMEOUT_MS,
  env = process.env,
  pagesWriter = undefined,
} = {}) {
  let timer = null, running = false, stopped = false, inFlight = null, epoch = 0;
  // 2026-11-29：同一份黑板再写一份到 Pages（匿名可读）。注入了 runInEdge 的测试默认不写，避免真的调 codehub-cli。
  const pages = pagesWriter !== undefined ? pagesWriter : (runInEdge ? null : require('./community-board-pages').createPagesBoardWriter({ openx, env, logger }));
  let lastPages = { ok: false, at: 0, reason: '未运行' };
  const edgeRun = runInEdge || capture.runInEdge;
  // 注入了 runInEdge 的测试仍走原来的无头 Edge 页面脚本。
  const cred = credential !== undefined ? credential : (runInEdge ? null : require('./openx-credential').sharedCredential());
  const controllers = new Set();
  let lastSig = '', lastSuccessAt = 0;
  let lastStatus = { ok: false, at: 0, reason: '未运行', boardReleaseId: 0 };

  // pauseMark：收件机刚切到「暂停收集」时发一次带 pause:true 的黑板（远程刹车绿区上行），这一趟不受「已暂停」限制。
  const activeOk = (my, ctl, pauseMark = false) => my === epoch && !(ctl && ctl.signal.aborted) && !!(host && host.isHost()) && (pauseMark || !host.store.readSettings().paused);

  async function resolveReleaseId() {
    let fromAddr = 0;
    if (receiverAddress && typeof receiverAddress.resolve === 'function') {
      try {
        const res = await receiverAddress.resolve();
        fromAddr = cleanBoardReleaseId(res && res.boardReleaseId);
      } catch { /* 回退到静态配置 */ }
    }
    return fromAddr || cleanBoardReleaseId(openx && openx.boardReleaseId);
  }

  async function runPublish({ force = false, pauseMark = false } = {}) {
    const my = epoch;
    if (stopped) return { ok: false, skipped: true, reason: '发布器已停止' };
    if (!host || !host.isHost()) return { ok: false, skipped: true, reason: '非收件机' };
    if (!pauseMark && host.store.readSettings().paused) return { ok: false, skipped: true, reason: '社区收集已暂停' };
    const ctl = new AbortController();
    controllers.add(ctl);
    try {
      const boardReleaseId = await resolveReleaseId();
      if (!activeOk(my, ctl, pauseMark)) return { ok: false, skipped: true, reason: '发布已取消或暂停' };
      if (!boardReleaseId) {
        lastStatus = { ok: false, at: now(), reason: '未配置黑板发布编号', boardReleaseId: 0 };
        return { ok: false, skipped: true, reason: lastStatus.reason };
      }
      if (!openx || !openx.projectPage || !openx.projectId) {
        lastStatus = { ok: false, at: now(), reason: '缺少内源配置', boardReleaseId };
        return { ok: false, skipped: true, reason: lastStatus.reason };
      }
      const board = { ...host.store.board('', { includeDaily: false, includeRanks: true }), ...(pauseMark ? { pause: true } : {}) };
      const sig = boardSignature(board);
      const description = serializeBoard(board);
      if (!description) {
        lastStatus = { ok: false, at: now(), reason: '榜单为空或序列化失败', boardReleaseId };
        return { ok: false, skipped: true, reason: lastStatus.reason };
      }
      if (!force && sig && sig === lastSig && now() - lastSuccessAt < unchangedMaxMs && (!pages || lastPages.ok)) {
        return { ok: true, skipped: true, reason: '榜单无变化' };
      }
      // Pages 与内源发布各走各的：Pages 写失败不影响下面写发布描述，反过来也一样。
      if (pages && typeof pages.write === 'function') {
        const json = serializeBoardJson(board);
        const pr = await pages.write(json, { signal: ctl.signal }).catch(e => ({ ok: false, reason: e && e.message ? e.message : String(e) }));
        lastPages = { ok: !!(pr && pr.ok), at: now(), reason: pr && pr.ok ? `已写到 Pages（${pr.commit}）` : (pr && pr.reason) || 'Pages 写入失败' };
        if (pr && pr.ok) logger.info?.(`[community-board] ${lastPages.reason}`);
        if (!activeOk(my, ctl, pauseMark)) return { ok: false, skipped: true, reason: '发布已取消或暂停' };
      }
      if (!cred && findEdgeFn && !findEdgeFn(env)) {
        lastStatus = { ok: false, at: now(), reason: '本机未找到 Edge', boardReleaseId };
        return { ok: false, reason: lastStatus.reason };
      }
      const pageUrl = String(openx.projectPage).replace(/\/+$/, '') + '/download';
      let readyHost = '';
      try { readyHost = new URL(pageUrl).host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); } catch { readyHost = ''; }
      if (!readyHost) return { ok: false, reason: '内源页面地址无效' };
      if (!activeOk(my, ctl, pauseMark)) return { ok: false, skipped: true, reason: '发布已取消或暂停' };
      const script = buildPublishScript({ boardReleaseId, projectId: openx.projectId, description });
      const res = cred ? await (async () => {
        let origin = '';
        try { origin = new URL(pageUrl).origin; } catch { return { ok: false, error: '内源页面地址无效' }; }
        const cancelled = { ok: false, error: '发布已取消或暂停' };
        let token = await Promise.race([cred.getToken({ reason: 'board-publish' }), abortWait(ctl.signal)]);
        if (ctl.signal.aborted || !activeOk(my, ctl, pauseMark)) return cancelled;
        if (!token) return { ok: false, error: `没拿到内源登录口令（${(cred.failure().reason || '').slice(0, 80)}）` };
        const go = () => runScriptWithToken(script, { token, origin, fetchImpl: fetchImpl || defaultNetFetch(), timeoutMs, signal: ctl.signal });
        let v = await go();
        if (v && v.needsLogin) {
          token = await Promise.race([cred.getToken({ reason: 'board-publish', force: true, exclude: token }), abortWait(ctl.signal)]);
          if (ctl.signal.aborted || !activeOk(my, ctl, pauseMark)) return cancelled;
          if (!token) return { ok: false, error: '内源登录口令被拒，重取也没拿到' };
          v = await go();
        }
        return v && !v.needsLogin ? { ok: true, value: v } : { ok: false, error: '内源要求登录' };
      })().catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) })) : await edgeRun({
        url: pageUrl,
        readyUrl: new RegExp('^https://' + readyHost + '/', 'i'),
        script,
        accept: v => !!v && !v.needsLogin,
        signal: ctl.signal,
        timeoutMs,
        loginGraceMs: Math.max(5000, timeoutMs - 5000),
        tag: 'hub-edge-community-board',
        logger,
        env,
      }).catch(e => ({ ok: false, error: e && e.message ? e.message : String(e) }));

      if (!activeOk(my, ctl, pauseMark)) return { ok: false, skipped: true, reason: '发布已取消或暂停' };
      const v = res && res.ok ? res.value : null;
      if (v && v.ok) {
        lastSig = sig;
        lastSuccessAt = now();
        lastStatus = { ok: true, at: lastSuccessAt, reason: v.unchanged ? '黑板已是最新' : '已同步到内源黑板', boardReleaseId };
        logger.info?.(`[community-board] ${lastStatus.reason}（release ${boardReleaseId}）`);
        return { ok: true, boardReleaseId, unchanged: !!v.unchanged };
      }
      const reason = (v && (v.stage ? `${v.stage}:${v.code || v.http || v.actualVersion || ''}` : v.reason))
        || (res && res.error) || '更新内源黑板失败';
      lastStatus = { ok: false, at: now(), reason, boardReleaseId };
      logger.warn?.('[community-board] 更新失败：', reason);
      return { ok: false, reason, boardReleaseId };
    } finally {
      controllers.delete(ctl);
    }
  }

  // 互斥：在途发布未结束时直接复用同一个 Promise，绝不并发启动两个 Edge。
  function publishOnce(opts = {}) {
    if (inFlight) return inFlight;
    inFlight = runPublish(opts).finally(() => { inFlight = null; });
    return inFlight;
  }

  function schedule(ms) {
    if (!running || stopped) return;
    if (timer) timers.clearTimeout(timer);
    timer = timers.setTimeout(async () => {
      timer = null;
      try { await publishOnce(); } catch (e) { logger.warn?.('[community-board] 定时发布出错：', e.message); }
      if (running && !stopped) schedule(periodMs);
    }, ms);
    timer?.unref?.();
  }

  function abortActive() {
    epoch++;
    for (const ctl of controllers) ctl.abort();
  }
  // 收件机切到「暂停收集」/「恢复收集」（复审 Codex R03：按最新意图驱动，快速暂停→恢复最终一定是正常榜）：
  //   每次调用记下最新意图（desiredPause）并 intentSeq+1、中止旧的在途发布；由唯一一条串行循环去发；
  //   真正发布前再看此刻的意图与 store 的暂停状态——仍在暂停才写 pause:true，已恢复就写正常榜；
  //   发完发现意图又变了，就按最新意图紧接着再发一次。stop() 之后挂起的意图全部作废。
  let desiredPause = null, intentSeq = 0, intentLoop = null;
  function requestIntent(pause) {
    desiredPause = pause; intentSeq += 1;
    abortActive();
    if (intentLoop) return intentLoop;
    intentLoop = (async () => {
      let last = { ok: false, skipped: true, reason: '发布器已停止' };
      try {
        while (!stopped) {
          const seq = intentSeq;
          if (inFlight) await inFlight.catch(() => {});
          if (stopped) break;
          if (seq !== intentSeq) continue;
          const wantPause = desiredPause === true && !!host.store.readSettings().paused;
          last = await publishOnce({ force: true, pauseMark: wantPause });
          if (seq === intentSeq) break;
        }
      } finally { intentLoop = null; }
      return last;
    })();
    return intentLoop;
  }
  const publishPause = () => requestIntent(true);
  const publishResume = () => requestIntent(false);
  function start() {
    if (running || stopped) return;
    running = true;
    schedule(firstDelayMs);
  }
  function stop() {
    stopped = true;
    running = false;
    if (timer) { timers.clearTimeout(timer); timer = null; }
    abortActive();
  }

  return { start, stop, abortActive, publishOnce, publishPause, publishResume, status: () => ({ ...lastStatus, pages: { ...lastPages } }), _inFlight: () => inFlight };
}

module.exports = { createBoardPublisher, buildPublishScript, FIRST_DELAY_MS, PERIOD_MS, UNCHANGED_MAX_MS };
