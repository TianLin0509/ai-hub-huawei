'use strict';
//   会话：会话目录同一口径（core/hub-session-directory.js：特殊会话、群聊成员、后台无人值守会话、非 AI 终端都不收），
//         发送走 session:send-prompt 的提交闭环，没打开的按 hub 命令同样方式恢复；
//   群聊：走用户在群聊里发言的同一个入口（groupTurnControls.dispatchGroupChatTurn）。
const directory = require('../core/hub-session-directory');
const { isAiKind } = require('../core/ai-kinds');
const { isBackgroundPurpose } = require('../core/session-background-purpose');
const { createScheduledPromptsService } = require('../core/scheduled-prompts');

const unattended = s => s.autonomous === true || isBackgroundPurpose(s.purpose) || s.hiddenFromSidebar === true;
const manageable = s => directory.manageableBase(s) && !unattended(s) && !s.readOnly && isAiKind(directory.baseKind(s.kind));

function createScheduledPromptsMain({ ipcMain, dataDir, sessionManager, listKnownSessions, loadSessionMeta, resumeSession, submitPrompt,
  getMeeting, listMeetings, isMeetingBusy, dispatchMeetingTurn, setMeetingIdle = () => {}, sendToRenderer, isRateWaiting = () => false, startDelayMs = 0, logger = console }) {
  const rateWaiting = id => { try { return isRateWaiting(id) === true; } catch { return false; } }; // 限流后在等自动继续（main/resume-candidates-service.js）
  function sessionInfo(id) {
    const live = sessionManager.getSession(id);
    if (live) {
      if (!manageable(live)) return null;
      const row = directory.rowOf(live, true, { isAgentTurnActive: sid => sessionManager.isAgentTurnActive(sid) });
      return { open: true, busy: row.state === 'running' || row.state === 'stuck', title: row.title, finishedAt: Number(sessionManager.sessions?.get?.(id)?.agentTurnFinishedAt) || 0, rateWaiting: rateWaiting(id) };
    }
    const meta = (listKnownSessions() || []).find(s => directory.idOf(s) === id) || loadSessionMeta(id);
    if (!meta || !manageable(meta)) return null;
    return { open: false, busy: false, rateWaiting: rateWaiting(id), title: String(meta.title || meta.name || '未命名会话').slice(0, 100) };
  }
  function meetingInfo(id) {
    const m = getMeeting(id);
    if (!m || !m.groupChat) return null;
    return { busy: !!isMeetingBusy(id), title: m.title || '群聊' };
  }
  // 群聊到点前先唤醒（Hub 重启后、点过「休眠会议室」后群聊和成员都是休眠的）：和侧栏点开群聊同一做法
  // （renderer/meeting-member-wake.js）——群聊状态改回空闲，休眠的成员各自按保存的会话记录走正常恢复。
  // 休眠的会话不在 sessionManager 里，所以按群聊登记的成员编号逐个查。部分成员没唤醒就带着醒的成员发，全都没醒才算失败。
  async function prepareMeeting(id) {
    const m = getMeeting(id);
    if (!m) throw Error('群聊已经不在了');
    if (m.status === 'dormant') setMeetingIdle(id);
    const ids = [...new Set(m.subSessions || [])];
    const asleep = ids.filter(sid => { const s = sessionManager.getSession(sid); return !s || s.status === 'dormant'; });
    if (!asleep.length) return '';
    const results = await Promise.allSettled(asleep.map(async sid => {
      const meta = loadSessionMeta(sid);
      const label = meta?.title || String(sid).slice(0, 8);
      try {
        if (!meta) throw Error('找不到成员的会话记录');
        if (!await resumeSession({ ...meta, hubId: sid, meetingId: id })) throw Error('没有恢复成功');
      } catch (error) { throw Error(`${label}：${error.message}`); }
    }));
    const failed = results.filter(r => r.status === 'rejected').map(r => r.reason.message);
    const woke = asleep.length - failed.length;
    if (!woke && asleep.length === ids.length) throw Error(`群聊成员都没能唤醒（${failed.join('；')}）`);
    logger.log?.('[scheduled-prompts] 群聊到点前唤醒成员', id, `woke=${woke}`, `failed=${failed.length}`);
    return `已唤醒 ${woke} 位休眠成员${failed.length ? `，${failed.length} 位没唤醒：${failed.join('；')}` : ''}`;
  }
  const service = createScheduledPromptsService({ dataDir, logger, deps: {
    sessionInfo, meetingInfo, prepareMeeting,
    resumeSession: async id => { const meta = loadSessionMeta(id); if (!meta) throw Error('找不到这个会话的记录'); return resumeSession({ ...meta, hubId: id }); },
    sendPrompt: (sessionId, text) => submitPrompt({ sessionId, text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true, preserveInput: true }),
    sendMeeting: (meetingId, text) => dispatchMeetingTurn(meetingId, { meetingId, userInput: text }),
    onChange: list => sendToRenderer('scheduled-prompts:changed', list),
    onNotice: notice => sendToRenderer('scheduled-prompts:notice', notice),
  } });

  // 新建表单里「发给」的候选：打开的在前，再列最近的休眠会话；群聊另列。
  function targets() {
    const rows = directory.listRows({ getAllSessions: () => sessionManager.getAllSessions(), listKnownSessions, manageable, closed: 40,
      isAgentTurnActive: sid => sessionManager.isAgentTurnActive(sid) });
    const sessions = rows.map(r => ({ type: 'session', id: r.id, title: r.title, open: r.open }));
    const meetings = (listMeetings() || []).filter(m => m && m.groupChat).map(m => ({ type: 'meeting', id: m.id, title: m.title || '群聊', open: m.status !== 'dormant' }));
    return [...sessions, ...meetings];
  }
  const wrap = fn => async (_event, args = {}) => { try { return { ok: true, ...(await fn(args)) }; } catch (error) { return { ok: false, error: error.message }; } };
  ipcMain.handle('scheduled-prompts:list', wrap(() => ({ tasks: service.list() })));
  ipcMain.handle('scheduled-prompts:targets', wrap(() => ({ targets: targets() })));
  ipcMain.handle('scheduled-prompts:create', wrap(args => ({ task: service.create(args) })));
  ipcMain.handle('scheduled-prompts:update', wrap(args => ({ task: service.update(args.id, args.patch || {}) })));
  ipcMain.handle('scheduled-prompts:remove', wrap(args => service.remove(args.id)));
  service.prepareMeeting = prepareMeeting; // 供单测直接验证群聊唤醒
  if (startDelayMs > 0) { const t = setTimeout(() => service.start(), startDelayMs); t.unref?.(); } else service.start();
  return service;
}

module.exports = { createScheduledPromptsMain, manageable };
