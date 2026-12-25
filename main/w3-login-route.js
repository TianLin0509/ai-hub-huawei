'use strict';
// 各功能「首选 w3 登录中心、失败走旧路兜底」的统一包装（2026-12-06）。
//   总开关关 / 没有登录中心 → 只走旧路（与改动前一致）；
//   用户已退出（暂停）→ 直接返回 needsLogin，不走旧路（避免退出后又被复制的登录态用起来）；
//   登录中心成功 → 用它的结果；登录中心明确没登上或 Edge 没起来 → 先让出空闲的中心 Edge，再静默走一次旧路；旧路也失败 → 返回登录中心的结果（带 needsLogin，界面据此提示「登录 w3」）；
//   写阶段已进入、结果未知、网络错误：不走旧路（避免重复提交）。
// 本地计数 w3-login/route-stats.json 只记各功能走了哪条路、成没成，供日后决定何时撤旧路；不进心跳、不进反馈包。
const path = require('path');
const P = require('../core/w3-login/profile');
const BUSY_EDGE_WAIT_MS = 4000;

function bump(dataDir, feature, key) {
  if (!dataDir) return;
  try {
    const file = P.paths(dataDir).stats;
    const all = P.readJson(file, {}) || {};
    const f = String(feature || 'other').slice(0, 24);
    const row = all[f] || {};
    row[key] = (Number(row[key]) || 0) + 1;
    row.at = Date.now();
    all[f] = row;
    P.writeJsonAtomic(file, all);
  } catch { /* 计数失败不影响功能 */ }
}

// pageMiss（2026-12-17 考勤读取失败）：只读取数时页面打开了、不是登录页，却认不出要的数据（如考勤页等满 90 秒没出现「打卡记录」）。
// 登录中心临时页只搬了门户与单点 Cookie，和本机 Edge 的完整登录态不同；只读可安全重试，所以换复制本机 Edge 登录态再读一次。
function canFallback(r, { readOnly = false, pageMiss = false } = {}) {
  return !!r && !r.ok && !r.paused && !r.aborted && !r.uncertain && !r.sent && !r.netError
    && !r.evalInterrupted && r.writePhaseEntered !== true
    && (r.writePhaseEntered === false || readOnly)
    && (r.needsLogin === true || r.launchFailed === true || (readOnly && (r.busy === true || (pageMiss && r.pageMiss === true))));
}

function pausedResult(center) {
  if (!(center?.isPaused?.() ?? center?.status?.()?.paused)) return null;
  return { ok: false, needsLogin: true, paused: true, writePhaseEntered: false, error: '已退出 w3 登录，自动登录已暂停' };
}

async function routeW3({ center, feature, shared, legacy, readOnly = false, dataDir = center?.paths ? path.dirname(center.paths.root) : '' }) {
  const paused = pausedResult(center);
  if (paused) { bump(dataDir, feature, 'paused'); return paused; }
  if (!shared || !center || !center.enabled()) return legacy();
  let first = null;
  try { first = await shared(); } catch {
    first = { ok: false, uncertain: !readOnly, error: readOnly ? '登录中心查询失败' : '提交结果尚未确认' };
  }
  if (first?.ok) { bump(dataDir, feature, 'center'); return first; }
  // 只有「明确没登上」或「Edge 根本没起来」才兜底；写阶段已进入、结果未知、网络错误一律不重发（设计审 Codex ⑤、Antigravity P0-2.1）。
  const missOk = readOnly && feature === 'attendance';
  if (!canFallback(first, { readOnly, pageMiss: missOk })) {
    bump(dataDir, feature, 'failed');
    if (!readOnly && first?.writePhaseEntered !== false && !first?.paused) return { ...first, ok: false, uncertain: true };
    return first;
  }
  const closed = first.busy || await center.closeIdle?.() !== false;
  const pausedAfterClose = pausedResult(center);
  if (pausedAfterClose) return pausedAfterClose;
  if (!closed) return first;
  let second = null;
  const legacyOpts = first.busy ? { edgeWaitMs: BUSY_EDGE_WAIT_MS } : (missOk && first.pageMiss ? { timeoutMs: PAGE_MISS_RETRY_MS } : undefined);
  try { second = await legacy(legacyOpts); } catch (e) { second = { ok: false, error: e.message }; }
  if (second?.ok) { bump(dataDir, feature, 'legacy'); return second; }
  bump(dataDir, feature, 'failed');
  // 登录中心已登上、只是页面认不出数据（pageMiss），兜底那趟却停在登录页或没起来：报前一次（页面停在哪），不误报成「要登录」。
  if (missOk && first.pageMiss && (!second || second.needsLogin || second.unavailable)) return first;
  // 登录中心没登上、兜底那趟登上了却认不出打卡记录：报兜底那次（带页面诊断），不误报「要登录」、不挡自动换 OD 页（审查 P1-4）。
  if (missOk && first.needsLogin && !first.paused && second?.pageMiss) return second;
  return first.needsLogin || first.busy ? first : (second || first);
}

// 给只认 runInEdge 的老模块（云文档取令牌、一键反馈提 Issue）用的替身：它们原来的「空白配置」那一趟（copyLoginState=false）
// 改在 w3 登录中心的临时页面里跑（带着 w3 单点登录，令牌只在内存）；「复制本机 Edge 登录态」那一趟照旧。
// 参数、返回字段、两阶段写保护都由原 runInEdge 处理，一个不少（设计审 Codex ⑤、Antigravity P0-2.1）。
let centerRef = null;
function setCenter(c) { centerRef = c || null; }
function centerEnabled() { try { return !!(centerRef && centerRef.enabled()); } catch { return false; } }
function centerRunInEdge(feature) {
  return async opts => {
    const { runInEdge } = require('./company-edge-capture');
    const paused = pausedResult(centerRef);
    if (paused) return { ...paused, w3Center: true };
    if (opts && opts.copyLoginState === false && centerEnabled()) {
      const center = centerRef;
      const writes = !!opts.writeScript;
      const r = await center.withPage({ feature, signal: opts.signal, writes }, page => runInEdge({ ...opts, page, signal: page.signal || opts.signal }));
      bump(center.paths ? path.dirname(center.paths.root) : '', feature, r?.ok ? 'center' : 'failed');
      if (!writes && canFallback(r, { readOnly: true })) {
        const hasExternalEdge = !!require('./edge-headless').findEdge(opts.env || process.env);
        if (hasExternalEdge) {
          const closed = r.busy || await center.closeIdle?.() !== false;
          const pausedAfterClose = pausedResult(center);
          if (pausedAfterClose) return { ...pausedAfterClose, w3Center: true };
          if (closed) {
            const legacy = await runInEdge(r.busy ? { ...opts, edgeWaitMs: BUSY_EDGE_WAIT_MS } : opts);
            if (legacy?.ok) return legacy;
            if (!r.needsLogin && !r.busy) return legacy;
          }
        }
      }
      return { ...r, w3Center: true };
    }
    if (centerEnabled()) { try { await centerRef.closeIdle(); } catch { /* 让出 edge 名额失败也继续 */ } }
    const pausedAfterClose = pausedResult(centerRef);
    if (pausedAfterClose) return { ...pausedAfterClose, w3Center: true };
    return runInEdge(opts);
  };
}

function getCenter() { return centerEnabled() || pausedResult(centerRef) ? centerRef : null; }
function signOutSignal() { return centerRef?.signOutSignal?.(); }

// 事件、命令都只作用于这个临时页面；关闭由登录中心负责。
function pageAsEdge(page) {
  const fs = require('fs'), os = require('os');
  let tmp = '';
  return {
    find: () => 'w3-center',
    // tmp：给下载记账放「下到一半就取消」的临时下载目录；用完删掉。
    launch: async () => {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-w3page-'));
      return { port: 0, tmp, get closed() { return !!page.closed; }, async close() { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 下次清 */ } }, closeSync() { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 下次清 */ } } };
    },
    fetchJson: async () => [{ type: 'page', webSocketDebuggerUrl: 'w3-center' }],
    listPages: async () => [{ type: 'page', webSocketDebuggerUrl: 'w3-center' }],
    connect: async (_ws, { onEvent } = {}) => {
      if (onEvent) page.on(onEvent);
      const send = (method, params = {}, ms = 15000) => (/^Browser\./.test(method) && page.browserSend ? page.browserSend(method, params, ms) : page.send(method, params, ms));
      return { send, get closed() { return !!page.closed; }, close() { if (onEvent) page.off(onEvent); } };
    },
  };
}

// pageMiss 兜底那趟的取数期限：真机复制登录态 6–11 秒读到，45 秒留足余量，也不长时间占着无头 Edge 名额（审查 P1-3）。
const PAGE_MISS_RETRY_MS = 45000;

module.exports = { routeW3, canFallback, pausedResult, bump, setCenter, centerEnabled, centerRunInEdge, getCenter, signOutSignal, pageAsEdge, BUSY_EDGE_WAIT_MS };
