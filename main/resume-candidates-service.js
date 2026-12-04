'use strict';
// 一键续跑候选清单的主进程接线（2-2，core/resume-candidates.js）：
//   启动 20 秒后读一次上一个 Hub 留下的会话清单（断了的），之后每分钟写心跳、巡逻判停（低开销模式下不巡逻）；
//   退出前补写一次心跳。界面经 resume:list / resume:dismiss / resume:prepare / resume:settle 操作，清单变化推 resume:changed。
const { ResumeCandidates } = require('../core/resume-candidates');

const TICK_MS = 60_000;
const FIRST_SCAN_MS = 20_000;

function createResumeCandidatesService({ ipcMain, dataDir, sessionManager, sendToRenderer = () => {}, lowOverhead = () => false,
  teamRole = () => null, logger = console, setTimer = setTimeout, setRepeat = setInterval }) {
  const factsOf = id => {
    const entry = sessionManager.sessions.get(id);
    const info = entry && entry.info || {};
    let cliExitedToShell = false;
    try { cliExitedToShell = !!(entry && entry.pty && sessionManager.isHostShellActive(id)); } catch { /* 读不到按没退出 */ }
    return {
      processAlive: !!(entry && entry.pty && !entry.confirmedExit),
      turnActive: !!(entry && entry.agentTurnActive),
      // 本回合已收到完成事件（Stop 回执 / 回合完成）；之后又开了新回合的不算。
      turnCompletedAt: entry && Number(entry.agentTurnCompletedAt) >= (Number(entry.agentTurnStartedAt) || 0) ? Number(entry.agentTurnCompletedAt) || 0 : 0,
      backgroundTasks: Number(info.nativeBackgroundTasks) || 0,
      cliExitedToShell,
      needsInput: info.needsUserInput === true || info.attentionState === 'needs-input' || info.modelConfirmationRequired === true,
      userInputAt: Number(entry && entry.lastInputAt) || 0,
      role: teamRole(id),
      closed: /^(closed)$/.test(String(info.status || '')),
    };
  };
  const service = new ResumeCandidates({
    dataDir,
    listSessions: () => sessionManager.getAllSessions(),
    factsOf,
    enabled: () => !lowOverhead(),
    onChange: list => sendToRenderer('resume:changed', { cards: list }),
  });
  const safe = (fn, fallback) => { try { return fn(); } catch (error) { logger.warn?.('[resume] failed:', error && error.message); return fallback; } };
  ipcMain.handle('resume:list', () => safe(() => ({ ok: true, cards: service.list() }), { ok: false, cards: [] }));
  ipcMain.handle('resume:dismiss', (_e, payload = {}) => safe(() => service.dismiss(String(payload.key || '')), { ok: false }));
  ipcMain.handle('resume:prepare', (_e, payload = {}) => safe(() => service.prepare(String(payload.key || '')), { ok: false, message: '续跑准备失败' }));
  ipcMain.handle('resume:settle', (_e, payload = {}) => safe(() => service.settle(String(payload.key || ''), payload.token || null, payload.result || {}), { ok: false }));
  return {
    service,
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
