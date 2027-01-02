'use strict';

function snapshotDebug(getSnapshot) {
  try {
    return { ok: true, snapshot: getSnapshot() };
  } catch (err) {
    return { ok: false, reason: 'snapshot_failed', detail: err.message };
  }
}

function registerGroupchatQueryIpc(ipcMain, deps) {
  const {
    getHubDataDir,
    groupchat,
    transcriptTap,
    reconcileAnswers = () => false,
    fromMainWindowFrame,
  } = deps;

  ipcMain.handle('groupchat:get-state', (_e, { meetingId }) => {
    // Pick up answer files written while nobody was watching (e.g. Hub restart).
    try { reconcileAnswers(meetingId); } catch {}
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    return orch.getState();
  });

  ipcMain.handle('groupchat:search-raw', (_e, { meetingId, query, limit } = {}) => {
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    return orch.searchRaw(query, limit);
  });

  // 卡片上的「打开回答文件」只传轮次和成员；路径由这里按登记查出并校验，界面拿到的一定是任务目录里的普通文件。
  ipcMain.handle('groupchat:open-answer-file', (_e, { meetingId, turnNum, sid } = {}) => {
    try {
      const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
      const entry = orch.answerFileFor(turnNum, sid);
      const msg = orch.state.messages.find(m => m && m.role === 'assistant' && m.sid === sid
        && Number(m.turnNum) === Number(turnNum) && !m.supplementReply && m.status !== 'progress_update');
      const filePath = require('../../core/group-answer-files').openablePath(getHubDataDir(), meetingId, entry, msg?.answer);
      return { ok: true, path: filePath };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('groupchat:read-raw', (_e, { meetingId, messageId } = {}) => {
    const orch = groupchat.getOrchestrator(getHubDataDir(), meetingId);
    return orch.readRaw(messageId);
  });

  ipcMain.handle('groupchat:read-tool-result', (event, reference = {}) => {
    if (typeof fromMainWindowFrame !== 'function' || !fromMainWindowFrame(event)) {
      throw new Error('仅主窗口允许读取群聊工具输出全文');
    }
    return require('../../core/groupchat-tool-compact').readGroupToolOutput(getHubDataDir(), reference);
  });

  ipcMain.handle('groupchat-codex-debug-state', async () =>
    snapshotDebug(() => transcriptTap.getCodexDebugSnapshot())
  );

  ipcMain.handle('groupchat-gemini-debug-state', async () =>
    snapshotDebug(() => transcriptTap.getGeminiDebugSnapshot())
  );
}

module.exports = {
  registerGroupchatQueryIpc,
  snapshotDebug,
};
