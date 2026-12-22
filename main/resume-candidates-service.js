'use strict';
// 一键续跑候选清单的主进程接线（2-2，core/resume-candidates.js）：
//   启动 20 秒后读一次上一个 Hub 留下的会话清单（断了的），之后每分钟写心跳、巡逻判停（低开销模式下不巡逻）；
//   退出前补写一次心跳。界面经 resume:list / resume:dismiss / resume:prepare / resume:settle 操作，清单变化推 resume:changed。
// 自动续跑（W5）另记三样运行事实（只在内存，每会话一条）：最近一次「本轮失败」事件、用户亲手发出的时刻、用户按停止 / 本轮中止的时刻。
const { ResumeCandidates } = require('../core/resume-candidates');

const TICK_MS = 60_000;
const FIRST_SCAN_MS = 20_000;
const KEEP = 200;

function remember(map, key, value) {
  map.delete(key); map.set(key, value);
  if (map.size > KEEP) map.delete(map.keys().next().value);
}

// extraNeedsInput：main.js 里和桌宠「等你」灯同一口径的判据（sessionNeedsUserInput + 终端权限弹窗 + 运行真相 waiting，审查 r1 P1-2）。
// compacting：软压缩进行中（压完由软压缩自己发「继续」，审查 r1 P2-2）。draftOf：主进程草稿库里的草稿（审查 r1 P0-4）。
function createResumeCandidatesService({ ipcMain, dataDir, sessionManager, sendToRenderer = () => {}, lowOverhead = () => false,
  autoEnabled = () => false, teamRole = () => null, extraNeedsInput = () => false, compacting = () => false, draftOf = () => '',
  quotaWaiting = () => false, onForget = () => {},
  logger = console, setTimer = setTimeout, setRepeat = setInterval, now = Date.now }) {
  const failures = new Map();   // sessionId -> { at, message, word }
  const userInputs = new Map(); // sessionId -> 用户从输入框亲手发出的时刻（卡片 / 原生会话没有终端输入时刻）
  const stops = new Map();      // sessionId -> 用户按停止 / 本轮中止的时刻
  let service = null;
  const noteTurnFailed = (sessionId, { at, message } = {}) => {
    if (!sessionId) return;
    let word = null;
    try { word = require('../core/turn-outcome').categorize(message, { failed: true }); } catch { word = null; }
    remember(failures, sessionId, { at: Number(at) || now(), message: String(message || '').slice(0, 300), word });
  };
  const noteUserInput = sessionId => {
    if (!sessionId) return;
    remember(userInputs, sessionId, now());
    stops.delete(sessionId); // 用户又发了新消息：之前按的停止不再算数（审查 r2 P1-1）
    service?.cancelSessionAuto(sessionId, 'user-active', '倒计时期间你在这个会话里发了消息');
  };
  const noteTurnAborted = sessionId => {
    if (!sessionId) return;
    failures.delete(sessionId);
    remember(stops, sessionId, now());
    service?.cancelSessionAuto(sessionId, 'user-stop', '你按了停止');
  };
  const factsOf = id => {
    const entry = sessionManager.sessions.get(id);
    const info = entry && entry.info || {};
    let cliExitedToShell = false;
    try { cliExitedToShell = !!(entry && entry.pty && sessionManager.isHostShellActive(id)); } catch { /* 读不到按没退出 */ }
    // 卡片 / 原生 / Lite 会话（DSH 卡片、Codex 原生、CodeAgent Lite）的回合状态不走 agentTurnActive（审查 r1 P0-3）：
    // 兜底看会话自己报的运行状态（turnInFlight、nativeRuntime.state）和开工时刻。
    const runtime = info.nativeRuntime || {};
    let inFlight = false;
    try { inFlight = typeof entry?.pty?.turnInFlight === 'function' && entry.pty.turnInFlight() === true; } catch { inFlight = false; }
    // 断线的原生会话不算在干活（审查 r2 P2-1：断线时 state 可能还停在 running）。
    const nativeBusy = runtime.connection !== 'disconnected' && (runtime.state === 'running' || runtime.state === 'waiting');
    const turnActive = !!(entry && entry.agentTurnActive) || inFlight || nativeBusy;
    // 原生运行状态在回合结束后仍保留最近一轮的开工时刻，照取（审查 r2 P1-1：失败后归零会让旧的「按过停止」永远压过新回合）。
    const startedAt = Math.max(Number(entry && entry.agentTurnStartedAt) || 0, Number(entry && entry.serveTurnStartedAt) || 0,
      Number(runtime.startedAt) || 0);
    // 用户操作时刻：输入框亲手发出 + 终端敲键（终端输入时刻里自动续跑自己写进去的那段排除掉）。
    const ptyAt = Number(entry && entry.lastInputAt) || 0;
    const ownPty = ptyAt && service ? service.isOwnInput(id, ptyAt) : false;
    const stopAt = Number(stops.get(id)) || 0;
    const userAt = Math.max(Number(userInputs.get(id)) || 0, ownPty ? 0 : ptyAt);
    let needsInput = info.needsUserInput === true || info.attentionState === 'needs-input' || info.modelConfirmationRequired === true;
    if (!needsInput) { try { needsInput = extraNeedsInput(id, entry) === true; } catch { needsInput = false; } }
    let compactingNow = false;
    try { compactingNow = compacting(id) === true; } catch { compactingNow = false; }
    return {
      processAlive: !!(entry && entry.pty && !entry.confirmedExit),
      turnActive,
      // 本回合已收到完成事件（Stop 回执 / 回合完成）；之后又开了新回合的不算。
      turnCompletedAt: entry && Number(entry.agentTurnCompletedAt) >= startedAt ? Number(entry.agentTurnCompletedAt) || 0 : 0,
      turnStartedAt: startedAt,
      lastFailure: failures.get(id) || null,
      nativeQuota: !!sessionManager.getNativeClaude?.(id) || !!quotaWaiting(id),
      suspending: !!entry?.suspendRequestedAt || info.status === 'suspending',
      backgroundTasks: Number(info.nativeBackgroundTasks) || 0,
      cliExitedToShell,
      needsInput,
      userInputAt: userAt,
      // 用户按了停止 / 本轮中止，且之后没再开新回合、也没再发消息。
      intent: stopAt && stopAt >= Math.max(startedAt, userAt) ? 'stop' : null,
      compacting: compactingNow,
      role: teamRole(id),
      closed: /^(closed)$/.test(String(info.status || '')),
    };
  };
  service = new ResumeCandidates({
    dataDir,
    listSessions: () => sessionManager.getAllSessions(),
    factsOf,
    enabled: () => !lowOverhead(),
    autoEnabled,
    draftOf,
    onChange: list => sendToRenderer('resume:changed', { cards: list }),
  });
  const safe = (fn, fallback) => { try { return fn(); } catch (error) { logger.warn?.('[resume] failed:', error && error.message); return fallback; } };
  ipcMain.handle('resume:list', () => safe(() => ({ ok: true, cards: service.list() }), { ok: false, cards: [] }));
  ipcMain.handle('resume:dismiss', (_e, payload = {}) => safe(() => service.dismiss(String(payload.key || '')), { ok: false }));
  ipcMain.handle('resume:prepare', (_e, payload = {}) => safe(() => service.prepare(String(payload.key || ''),
    { auto: payload.auto === true, draftPending: payload.draftPending === true, immediate: payload.immediate === true }), { ok: false, message: '续跑准备失败' }));
  // 自动续跑（W5）：倒计时里取消这一次、单个会话的开关、查当前开关、倒计时中用户在这个会话里打字。
  ipcMain.handle('resume:cancel-auto', (_e, payload = {}) => safe(() => service.cancelAuto(String(payload.key || '')), { ok: false }));
  ipcMain.handle('resume:cancel-session-auto', (_e, payload = {}) => safe(() => service.cancelSessionAuto(String(payload.sessionId || '')), { ok: false }));
  ipcMain.handle('resume:set-session-auto', (_e, payload = {}) => safe(() => service.setSessionAuto(String(payload.sessionId || ''), payload.on !== false), { ok: false }));
  ipcMain.handle('resume:auto-settings', (_e, payload = {}) => safe(() => ({ ok: true, ...service.autoSettings(String(payload.sessionId || '')) }), { ok: false }));
  ipcMain.handle('resume:settle', (_e, payload = {}) => safe(() => service.settle(String(payload.key || ''), payload.token || null, payload.result || {}), { ok: false }));
  const forgetSession = (sessionId, opts) => safe(() => {
    failures.delete(sessionId); userInputs.delete(sessionId); stops.delete(sessionId);
    try { onForget(sessionId); } catch {}
    return service.forgetSession(sessionId, opts);
  });
  return {
    service,
    factsOf,
    noteTurnFailed: (sessionId, info) => safe(() => noteTurnFailed(sessionId, info)),
    noteUserInput: sessionId => safe(() => noteUserInput(sessionId)),
    noteTurnAborted: sessionId => safe(() => noteTurnAborted(sessionId)),
    // 会话关闭（休眠）/ 永久删除（审查 r1 P1-3）。
    forgetSession,
    noteSuspended: (id, reason) => safe(() => {
      if (['user-close','user-suspend','user-delete','user-bulk-idle','bulk-idle','memory-release'].includes(reason)) return forgetSession(id);
      if (['idle-timeout','memory-pressure','low-overhead-soft-cap'].includes(reason)) service.noteAutoSuspended(id);
    }),
    start() {
      const first = setTimer(() => { safe(() => service.scanPreviousHubs()); safe(() => service.tick()); }, FIRST_SCAN_MS);
      first?.unref?.();
      const timer = setRepeat(() => safe(() => service.tick()), TICK_MS);
      timer?.unref?.();
    },
    beforeQuit() { safe(() => service.markQuitting()); },
  };
}

module.exports = { createResumeCandidatesService };
