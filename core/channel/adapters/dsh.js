'use strict';
// 合同：core/channel/registry.js 文件头 + 适配器合同（P3 定稿）；设计 v2 §4.3 + v2.1 修订 R2。
//
// 结构化侧 = 共享 DSH ACP 宿主上的一个会话（DshCardSession，managedByChannel）；终端侧 = 交接拉起的 dsh-tui（DshCliSession，managedByChannel）。
// - 去终端：closeSessionStrict（回合在跑先 cancel、等收尾，再 session/close；失败 reject，原绑定保持）→ 起 TUI --resume；
//   撞写锁（DSH_LOCK_BUSY，约 5.6 秒退出码 1）先结束旧 TUI、确认退出，再有界退避重试；就绪要求画面静止，并核对接回的是原会话。
// - 回卡片：结束 TUI 并确认退出 → 每次重新取宿主（宿主空闲 60 秒会自己退出）→ session/resume（宿主 loadSession=false）。
// - 同一会话同一时刻只一个 close / load / launch；同一时刻只冷启一个 TUI（core/dsh-session-ops.js）。
// - 永不结束共享宿主：forceStop 只做严格释放；killablePids 只含 TUI。
//
// 与宿主（session-channel-host，P4 接线）的约定见文件尾 HOST_CONTRACT。
const path = require('node:path');
const { withDshSessionOp, withDshTuiLaunchSlot, currentDshSessionOp } = require('../../dsh-session-ops');

const KIND = 'dsh';
// 实测（S2 黄区 15 次 + S2b 3 次）：终端就绪 4.8–6.3 秒；宿主冷启 initialize 2.5–3.6 秒；整机很忙时 DSH 冷启 >60 秒。
const PTY_READY_TIMEOUT_MS = 150_000;
const STRUCTURED_READY_TIMEOUT_MS = 150_000;
const TERMINAL_EXPECTED_MS = 6_000;
const LAUNCH_STALL_MS = 60_000;
const BOUND_AFTER_READY_MS = 15_000;
const READY_QUIET_MS = 1_000;
const READY_QUIET_MAX_MS = 8_000;
const LOCK_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const TUI_EXIT_WAIT_MS = 5_000;
const RESUME_RETRY_DELAYS_MS = [1_000, 2_000];
const CANCEL_SETTLE_MS = 15_000;
const FORCE_CANCEL_SETTLE_MS = 5_000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isCardSession = handle => !!handle && typeof handle.closeStrict === 'function';
const isCliSession = handle => !!handle && typeof handle.killAndWait === 'function';
// 最近一次见到的两侧句柄：交接途中宿主可能已经换掉 ctx.handle，读会话记录时还要用到。
const lastHandles = new Map();

function remember(ctx, key, value) {
  if (!ctx) return;
  const d = Object.getOwnPropertyDescriptor(ctx, key);
  if (!d || d.writable || d.set) ctx[key] = value;
}
function structuredOf(ctx) {
  for (const h of [ctx?.structured, ctx?.handle]) if (isCardSession(h)) return h;
  return lastHandles.get(ctx?.sessionId)?.structured || null;
}
function ptyOf(ctx) {
  for (const h of [ctx?.pty, ctx?.handle]) if (isCliSession(h)) return h;
  return null;
}
function note(ctx, side, handle) {
  if (!ctx?.sessionId || !handle) return;
  const entry = lastHandles.get(ctx.sessionId) || {};
  entry[side] = handle;
  lastHandles.set(ctx.sessionId, entry);
}
const live = ctx => typeof ctx?.channelToken !== 'function' || ctx.channelToken() !== false;
const step = (ctx, name, detail) => { try { ctx?.emitStep?.(name, detail); } catch {} };

function nativeId(info) { return info?.acpSid || null; }
// 新建卡片尚未拿到原生会话号，先保留它，不能停掉后才发现终端与回退都无从恢复。
function precheck(ctx, to) {
  if (to === 'pty' && !nativeId(ctx?.info)) {
    throw Object.assign(new Error('DSH 会话正在准备，请稍后再打开终端'), { code: 'DSH_NO_SESSION_ID' });
  }
}
const superseded = () => Object.assign(new Error('这次交接已被取代'), { code: 'SUPERSEDED' });
function sessionIdOf(ctx, resumeId) { return resumeId || nativeId(ctx?.info) || null; }

function structuredPids() { return []; }
function ptyPids(ctx) {
  const pid = Number(ptyOf(ctx)?.pid);
  const shared = Number(ctx?.sharedHostPid);
  return pid > 0 && pid !== shared ? [pid] : [];
}

// ---------- 结构化侧 ----------

async function startStructured(ctx, { resumeId } = {}) {
  const id = sessionIdOf(ctx, resumeId);
  if (!id) throw Object.assign(new Error('DSH 结构化通道需要明确的会话 ID'), { code: 'DSH_NO_SESSION_ID' });
  if (typeof ctx?.relaunchStructured !== 'function') throw new Error('接线缺少结构化启动入口');
  // 释放结果未知：停在明确的未决态，不回滚、不重绑（迟到的 close 生效后，沿用或新绑的卡片都会收不到事件）。
  if (currentDshSessionOp(id)?.unknown) throw Object.assign(new Error('DSH 会话上一次释放还没得到确认，暂不重新接回'), { code: 'DSH_CLOSE_PENDING' });
  // 回滚到卡片（释放明确失败、原绑定还在）：原会话对象照常可用，直接沿用，不重新接回。
  const current = structuredOf(ctx);
  if (stillBound(current, id)) return current;
  // 终端里聊过的轮次从这次终端的事件日志读回卡片历史。
  const last = lastHandles.get(ctx?.sessionId)?.pty;
  // 新终端在启动时已创建空文件。只用确实绑定过原会话的记录，否则让宿主取原先保存的日志。
  const terminalLog = last?.threadId === id ? last.log : undefined;
  let lastError = null;
  for (let attempt = 0; attempt <= RESUME_RETRY_DELAYS_MS.length; attempt++) {
    if (!live(ctx)) throw superseded();
    // 每次都由宿主新建会话对象：工厂（structuredFactory）重新取共享宿主，不复用可能已空闲退出的旧宿主。
    const handle = await ctx.relaunchStructured({ resumeId: id, dsh: { managedByChannel: true, ...(terminalLog ? { terminalLog } : {}) } });
    if (!live(ctx)) { safeKill(handle); throw superseded(); }
    remember(ctx, 'structured', handle);
    note(ctx, 'structured', handle);
    try {
      await handle.start();
      if (!live(ctx)) throw superseded();
      if (handle.threadId !== id) throw Object.assign(new Error('DSH 卡片接回的不是原会话'), { code: 'DSH_SESSION_MISMATCH' });
      return handle;
    } catch (error) {
      lastError = error;
      // 原会话的释放结果未知 / 别的操作在进行：不回滚重绑，直接把原因交给控制器。
      if (['DSH_CLOSE_PENDING', 'DSH_SESSION_BUSY', 'DSH_SESSION_MISMATCH'].includes(error?.code)) { safeKill(handle); throw error; }
      safeKill(handle);
      // 启动超时后可能已经在打开终端。旧操作不能再写「卡片接回没成功，稍后重试」。
      if (!live(ctx)) throw superseded();
      if (attempt === RESUME_RETRY_DELAYS_MS.length) break;
      step(ctx, 'dsh-resume-retry', `卡片接回没成功，${RESUME_RETRY_DELAYS_MS[attempt] / 1000} 秒后重试（${error?.message || error}）`);
      await sleep(RESUME_RETRY_DELAYS_MS[attempt]);
    }
  }
  throw lastError;
}

// 适配器主动结束句柄时先打标记：宿主据此把随后的 exit 当成移交，而不是会话崩溃或用户关闭（HOST_CONTRACT 第 3 条）。
function safeKill(handle) {
  try { if (handle && typeof handle === 'object') handle.channelHandoffStop = true; } catch {}
  try { handle?.kill?.(); } catch {}
}
function stillBound(handle, id) {
  return !!handle && !handle.closed && !handle.killing && handle.threadId === id && handle.runtime?.connection === 'connected'
    && handle.client && !handle.client.closed && handle.host?.members?.get(id) === handle.client;
}

// 停结构化侧 = 严格释放本会话（永不结束共享宿主）；成功后把会话对象交还宿主收起（只释放宿主引用，不再发 close）。
async function stopStructured(ctx, { cancelSettleMs = CANCEL_SETTLE_MS } = {}) {
  const handle = structuredOf(ctx);
  if (!handle) return { sourceConfirmedStopped: true, noHandle: true };
  const result = await handle.closeStrict({ cancelSettleMs });
  await disposeStructured(ctx, handle);
  return { ...result, sourceConfirmedStopped: true };
}

// 收起会话对象：只释放宿主引用（释放已成功，kill 不会再发 close）。不走宿主的 stopCurrent——
// DshCardSession.pid 是共享宿主的 PID，按进程树结束会连坐同宿主的其他会话。
async function disposeStructured(ctx, handle) {
  safeKill(handle);
  remember(ctx, 'structured', null);
}

// 兜底第 1 次原地重连：宿主还在就先严格释放（确认旧回合已停），宿主已崩溃则回合随进程结束；然后按同一 id 接回。
async function reconnectStructured(ctx, { resumeId } = {}) {
  const handle = structuredOf(ctx);
  let confirmed = true;
  if (handle && handle.client && !handle.client.closed) {
    try { await stopStructured(ctx); } catch (error) { confirmed = false; if (error?.resultUnknown !== true) throw error; }
  } else if (handle) await disposeStructured(ctx, handle);
  if (!confirmed) return { sourceConfirmedStopped: false, resultUnknown: true };
  await startStructured(ctx, { resumeId });
  return { sourceConfirmedStopped: true };
}

// ---------- 终端侧 ----------

// 交接拉起的 dsh-tui 的会话参数（P4 在 relaunchPty 时并入 buildDshCliOptions 的结果）。
function terminalSessionOptions() {
  return { managedByChannel: true, readyQuietMs: READY_QUIET_MS, readyQuietMaxMs: READY_QUIET_MAX_MS,
    launchStallMs: LAUNCH_STALL_MS, boundAfterReadyMs: BOUND_AFTER_READY_MS };
}

async function startPty(ctx, { resumeId, cols, rows, force } = {}) {
  const id = sessionIdOf(ctx, resumeId);
  if (!id) throw Object.assign(new Error('DSH 终端接管需要明确的会话 ID'), { code: 'DSH_NO_SESSION_ID' });
  const launch = typeof ctx?.relaunchPty === 'function' ? ctx.relaunchPty : typeof ctx?.startPty === 'function' ? ctx.startPty : null;
  if (!launch) throw new Error('接线缺少终端启动入口');
  const startedAt = Date.now();
  const deadline = startedAt + PTY_READY_TIMEOUT_MS;
  const tick = setInterval(() => {
    if (!live(ctx)) { clearInterval(tick); return; }
    const sec = Math.round((Date.now() - startedAt) / 1000);
    step(ctx, 'dsh-terminal-wait', sec * 1000 > TERMINAL_EXPECTED_MS ? `正在接回 DSH 终端 · 已等待 ${sec} 秒（通常约 6 秒）` : `正在接回 DSH 终端 · 已等待 ${sec} 秒`);
  }, 1000);
  tick.unref?.();
  try {
    return await withDshSessionOp(id, 'launch', async () => {
      let lastError = null;
      for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt++) {
        if (!live(ctx)) throw superseded();
        const handle = await withDshTuiLaunchSlot(async () => {
          if (!live(ctx)) throw superseded();
          const h = await launch.call(ctx, { resumeId: id, attach: false, cols, rows, force, dsh: terminalSessionOptions() });
          if (!live(ctx)) throw Object.assign(superseded(), { handle: h });
          remember(ctx, 'pty', h);
          note(ctx, 'pty', h);
          try { await h.start(); return h; }
          catch (error) { error.handle = h; throw error; }
        }).catch(error => { lastError = error; return null; });
        if (handle) {
          if (!live(ctx)) { await endTerminal(ctx, handle); throw superseded(); }
          if (handle.threadId !== id) {
            await endTerminal(ctx, handle);
            throw Object.assign(new Error('DSH 终端接回的不是原会话'), { code: 'DSH_SESSION_MISMATCH' });
          }
          return handle;
        }
        // 失败的那只 TUI 先结束并确认退出，防止它迟到拿锁。
        const exited = await endTerminal(ctx, lastError?.handle);
        if (!exited) throw Object.assign(new Error('上一次打开的 DSH 终端没能确认退出，这次不再重试'), { code: 'DSH_TUI_NOT_EXITED', cause: lastError });
        if (!live(ctx)) throw superseded();
        if (lastError?.code !== 'DSH_LOCK_BUSY' || attempt === LOCK_RETRY_DELAYS_MS.length) break;
        const delay = LOCK_RETRY_DELAYS_MS[attempt];
        if (Date.now() + delay >= deadline) break;
        step(ctx, 'dsh-lock-retry', `会话的写入锁还没放开，${delay / 1000} 秒后第 ${attempt + 2} 次打开终端`);
        await sleep(delay);
      }
      if (lastError) delete lastError.handle;
      throw lastError || new Error('DSH 终端没能打开');
    });
  } finally { clearInterval(tick); }
}

// 结束 TUI 并确认进程退出；返回是否已确认退出。宿主的 stopPty 再做一次登记清理（对已退出的句柄是空操作）。
async function endTerminal(ctx, handle) {
  if (!handle) return true;
  let exited = true;
  try { exited = isCliSession(handle) ? (await handle.killAndWait(TUI_EXIT_WAIT_MS)).exited : (safeKill(handle), true); }
  catch { exited = false; }
  // 宿主的 stopPty 按会话号清理当前进程。旧终端迟到时只能结束它自己。
  if (ctx?.pty === handle || ctx?.handle === handle) {
    try { await ctx.stopPty?.(handle, { timeoutMs: TUI_EXIT_WAIT_MS, channelSwitch: true }); } catch {}
  }
  if (ctx?.pty === handle) remember(ctx, 'pty', null);
  return exited;
}

async function stopPty(ctx) {
  const handle = ptyOf(ctx);
  if (!handle) return { sourceConfirmedStopped: true, noHandle: true };
  const exited = await endTerminal(ctx, handle);
  if (!exited) throw Object.assign(new Error('DSH 终端没能确认退出'), { code: 'DSH_TUI_NOT_EXITED' });
  return { sourceConfirmedStopped: true };
}

// 「强制用终端打开」停来源：结构化侧只做严格释放（短等回合收尾）；终端侧走控制器缺省（只按 killablePids 快照结束 TUI 树）。
async function forceStop(ctx, o = {}) {
  const from = o.from || (ptyOf(ctx) ? 'pty' : 'structured');
  if (from === 'structured') {
    const handle = structuredOf(ctx);
    if (!handle) return { sourceConfirmedStopped: true };
    try { return await stopStructured(ctx, { cancelSettleMs: Math.min(FORCE_CANCEL_SETTLE_MS, Number(o.timeoutMs) || FORCE_CANCEL_SETTLE_MS) }); }
    catch (error) { return { sourceConfirmedStopped: false, resultUnknown: true, error: error?.message || String(error), code: error?.code || null }; }
  }
  if (typeof ctx?.defaultForceStop === 'function') return ctx.defaultForceStop(o);
  return stopPty(ctx);
}

function prelude() { return null; }

async function ready(ctx, channel) {
  if (channel === 'structured') {
    const handle = structuredOf(ctx);
    if (!handle) throw new Error('DSH 结构化通道还没建立');
    await handle.start();
    if (handle.runtime?.connection !== 'connected') throw new Error('DSH 结构化通道未连上：' + (handle.runtime?.reason || handle.runtime?.connection || '未知'));
    const id = nativeId(ctx?.info);
    if (id && handle.threadId !== id) throw Object.assign(new Error('DSH 卡片接回的不是原会话'), { code: 'DSH_SESSION_MISMATCH' });
    return;
  }
  const handle = ptyOf(ctx);
  if (!handle) throw new Error('DSH 终端还没打开');
  await handle.start();
  if (handle.runtime?.connection !== 'connected') throw new Error('DSH 终端未就绪：' + (handle.runtime?.reason || '未知'));
  const id = nativeId(ctx?.info);
  if (id && handle.threadId !== id) throw Object.assign(new Error('DSH 终端接回的不是原会话'), { code: 'DSH_SESSION_MISMATCH' });
}

// ---------- 待发箱核对 ----------

function userMessagesOf(handle) {
  if (!handle) return null;
  if (isCliSession(handle)) {
    return (handle.records || []).map((r, i) => ({ id: r.userMessageId || `cli:${i}`, text: r.text || '', ts: Number(r.createdAt) || 0,
      clientSubmissionId: r.submissionId || null, sourceIndex: i }));
  }
  if (isCardSession(handle)) {
    const out = [];
    let i = 0;
    for (const turn of handle.history?.values?.() || []) {
      const items = turn.id === handle.active?.turnId ? [...(handle.items?.values?.() || [])] : turn.items || [];
      const user = items.find(item => item.type === 'userMessage');
      if (!user) continue;
      const text = (user.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('\n');
      out.push({ id: user.id || `${turn.id}:user`, text, ts: Number(user.hubStartedAt || turn.hubStartedAt) || 0,
        clientSubmissionId: user.clientId || null, sourceIndex: i++ });
    }
    return out;
  }
  return null;
}

function handlesOf(ctx) {
  const remembered = lastHandles.get(ctx?.sessionId) || {};
  return [ptyOf(ctx) || remembered.pty, structuredOf(ctx)].filter(Boolean);
}

async function transcriptCursor(ctx) {
  const counts = {};
  for (const handle of handlesOf(ctx)) counts[isCliSession(handle) ? 'pty' : 'structured'] = userMessagesOf(handle)?.length || 0;
  return { type: 'dsh', sessionId: nativeId(ctx?.info), at: Date.now(), counts };
}

// 游标之后的用户原话：终端事件日志（DshCliSession.records）+ ACP 历史（DshCardSession.history）。
// 两侧都读不到 → complete:false（不自动补发）。悬空工具：卡片侧最后一轮还有未结束的工具且之后没有新的用户消息。
async function transcriptTail(ctx, { cursor } = {}) {
  const handles = handlesOf(ctx);
  if (!handles.length) return { messages: [], complete: false, danglingTool: null };
  const since = Number(cursor?.at) || 0;
  const seen = new Set();
  const messages = [];
  for (const handle of handles) {
    for (const m of userMessagesOf(handle) || []) {
      if (m.ts && m.ts < since) continue;
      const key = m.clientSubmissionId || `${m.text}\u0000${Math.round(m.ts / 1000)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      messages.push(m);
    }
  }
  messages.sort((a, b) => a.ts - b.ts);
  return { messages, userTexts: messages.map(m => m.text), complete: true, danglingTool: danglingToolOf(structuredOf(ctx)) };
}

function danglingToolOf(handle) {
  if (!isCardSession(handle)) return null;
  const turns = [...(handle.history?.values?.() || [])];
  const last = turns.at(-1);
  if (!last || last.status === 'completed') return null;
  const items = last.id === handle.active?.turnId ? [...(handle.items?.values?.() || [])] : last.items || [];
  const tool = items.filter(item => item.type === 'acpTool' && item.status === 'inProgress').at(-1);
  return tool ? { id: tool.toolCallId || tool.id, name: tool.title || tool.kind || 'tool' } : null;
}

// 卡片里做不了、要到真实终端里做的命令（设计 §4.3：卡片内不支持中途换模型、分支）。
function unsupportedInStructured(text) {
  const t = String(text || '').trim();
  return /^\/(?:login|logout|fork)\b/i.test(t) || /^\/model\s+\S/i.test(t);
}

// ---------- 结构化会话工厂（P4 的 session-manager 在建结构化 DSH 会话、relaunchStructured 时调用）----------
// buildOptions(extra) 由调用方提供：buildDshCliOptions(kind, {...opts, id, cwd, ...extra}, getConfig(), getHubDataDir(), env)。
// 每次调用都重新取共享宿主（结构化专用池，与旧卡片试点的宿主进程分开），宿主空闲退出后交回也能拿到活的宿主。
// permissionMode：会话当前的权限档。宿主的权限档是进程启动参数（DSH_PERMISSION_MODE），同一家目录下不同档各用一个宿主
// （Issue #1094：换档后按原会话恢复，若回到还没空闲退出的旧档宿主，新档就不生效）。完全放开（或没给）池名、标签与以前一致。
function createStructuredDshDriver({ selection, scope, dataDir, buildOptions, terminalLog, acquire, permissionMode = null, assistantSessionId = '', commandSessionId = '', skillEnv } = {}) {
  if (!scope) throw new Error('DSH 结构化会话缺少 dshScope');
  if (typeof buildOptions !== 'function') throw new Error('DSH 结构化会话缺少启动参数构建函数');
  const hosts = require('../../dsh-card-host');
  const permission = hosts.hostPermissionKey(permissionMode);
  const code = permission ? permission.slice(-1) : '';
  const host = (acquire || hosts.acquireDshCardHost)(hosts.structuredHostScope(scope) + permission, { dataDir, assistantSessionId,
    commandSessionId, skillEnv, runtimeKey:selection?.key, tagFor: index => `dshcard-${scope}-s${code}${index}` });
  try {
    const tap = dataDir ? path.join(dataDir, 'acp', 'card-' + scope, `stream-${host.tag.replace(/[^\w.-]/g, '_')}.jsonl`) : null;
    const built = buildOptions({ dshCardAcp: true, dshCardScope: scope, dshCardKeyTag: host.tag, ...(tap ? { dshStreamTap: tap } : {}) }, selection);
    host.setLaunch({ ...built.launch, cwd: built.home });
    const { DshCardSession } = require('../../dsh-card-session');
    return new DshCardSession({ ...built, defaultMode: null, host, managedByChannel: true, terminalLog: terminalLog || undefined });
  } catch (error) { host.release(); throw error; }
}

const HOST_CONTRACT = `
DSH 适配器对宿主（session-channel-host / session-manager，P4）的要求：
1. relaunchStructured({resumeId, dsh:{managedByChannel:true, terminalLog?}}) → 用 structuredFactory(=createStructuredDshDriver) 新建 DshCardSession 并返回（不调 start，适配器自己调）。
   dshScope 取会话落盘值（core/dsh-scope.js dshScopeFor）；terminalLog 优先用 dsh.terminalLog（刚结束的终端），没有再取 dshTerminalLogFor(meta)。
2. relaunchPty / startPty({resumeId, attach:false, cols, rows, force, dsh}) → new DshCliSession({...buildDshCliOptions(kind,{...opts, acpSid:resumeId, dshCardScope:dshScope}), ...dsh}) 并返回（不调 start）。
3. 结构化句柄由适配器自己 kill()（只释放宿主引用，会发 exit 事件）：宿主在通道切换期间不得把它当作会话关闭；也不得对它调 stopCurrent 按进程树结束（它的 pid 是共享宿主）。
   stopPty(handle, {channelSwitch:true})：终端句柄已由适配器 killAndWait 确认退出，宿主只做登记清理（对已退出的句柄是空操作）。
4. 终端 bound 事件的 path 写回会话 meta.dshTerminalLog（回卡片时读回终端里聊过的轮次）。
5. channelPids：killablePids 只含 DshCliSession.pid；sharedHostPid = DshCardSession.host.pid；isProtectedPid 命中 dsh-card-host。
`;

module.exports = {
  kind: KIND, hotAttach: false, sharedHost: true, terminalWritesWhenAttached: false,
  ptyReadyTimeoutMs: PTY_READY_TIMEOUT_MS, structuredReadyTimeoutMs: STRUCTURED_READY_TIMEOUT_MS,
  // startPty 内部已经等待 DSH 绑定和就绪。与正常冷接一样给清理留 5 秒。
  forceStartTimeoutMs: PTY_READY_TIMEOUT_MS + 5000,
  precheck, checkTerminalRequest: precheck,
  nativeId, structuredPids, ptyPids,
  startStructured, stopStructured, reconnectStructured, startPty, stopPty, forceStop,
  prelude, ready, transcriptCursor, transcriptTail, unsupportedInStructured,
  structuredFactory: createStructuredDshDriver, createStructuredDshDriver, terminalSessionOptions,
  HOST_CONTRACT,
  _lastHandles: lastHandles,
};
