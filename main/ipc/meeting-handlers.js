'use strict';
const { suspendMeetingRoom } = require('../../core/meeting-room-suspend.js');

function withUserRenameFields(fields) {
  if (fields && typeof fields.title === 'string' && !fields.autoTitleGenerated) {
    return { ...fields, userRenamed: true, autoTitlePending: false };
  }
  return fields;
}

function isValidMeetingId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id) && id.length > 0 && id.length < 256;
}

function reindexParticipantsAfterRemoval(participants, removedIndex) {
  if (!Array.isArray(participants)) return null;
  return participants
    .filter(index => index !== removedIndex)
    .map(index => index > removedIndex ? index - 1 : index);
}

function reindexSerialWorkflowAfterRemoval(serialWorkflow, removedIndex, stableRemovedMemberId = null) {
  if (!serialWorkflow || typeof serialWorkflow !== 'object' || !Array.isArray(serialWorkflow.steps)) {
    return serialWorkflow || null;
  }
  const removedMemberId = stableRemovedMemberId || ('m' + (removedIndex + 1));
  const remapMemberId = (memberId) => {
    if (stableRemovedMemberId) return memberId === removedMemberId ? null : memberId;
    const match = /^m(\d+)$/.exec(String(memberId || ''));
    if (!match) return memberId;
    const oneBased = Number(match[1]);
    if (memberId === removedMemberId) return null;
    return oneBased > removedIndex + 1 ? 'm' + (oneBased - 1) : memberId;
  };
  const mappedSteps = serialWorkflow.steps
    .map((step, index) => ({
      step: Array.isArray(step) ? step.map(remapMemberId).filter(Boolean) : [],
      config: Array.isArray(serialWorkflow.stepConfigs) && serialWorkflow.stepConfigs[index]
        ? serialWorkflow.stepConfigs[index]
        : null,
    }))
    .filter(item => item.step.length > 0);
  const steps = mappedSteps.map(item => item.step);
  const stepConfigs = mappedSteps.map(item => item.config || { name: '', prompt: '' });
  const loop = serialWorkflow.loop && typeof serialWorkflow.loop === 'object'
    ? {
        ...serialWorkflow.loop,
        enabled: serialWorkflow.loop.enabled && steps.length >= 2,
      }
    : serialWorkflow.loop;
  return {
    ...serialWorkflow,
    enabled: !!serialWorkflow.enabled && steps.length > 0,
    steps,
    ...(Array.isArray(serialWorkflow.stepConfigs) || serialWorkflow.schemaVersion >= 2 ? { stepConfigs } : {}),
    ...(loop ? { loop } : {}),
  };
}

function switchScene({ meetingId, scene, covenant, deps }) {
  const {
    getHubDataDir,
    logger = console,
    meetingManager,
    scenes,
    sendToRenderer,
    slotIds = [],
  } = deps;


  if (!isValidMeetingId(meetingId)) return { ok: false, error: 'invalid meetingId' };
  if (!scenes.getScene(scene)) return { ok: false, error: `invalid scene: ${scene}` };
  const meeting = meetingManager.getMeeting(meetingId);
  if (!meeting) return { ok: false, error: 'meeting not found' };

  const fields = { scene };
  if (typeof covenant === 'string') fields.covenantText = covenant;

  let updated;
  try {
    updated = meetingManager.updateMeeting(meetingId, fields);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!updated) return { ok: false, error: 'update failed' };

  const text = typeof covenant === 'string' ? covenant : (updated.covenantText || '');
  try {
    const hubDataDir = getHubDataDir();
    scenes.writeCovenantSnapshot(hubDataDir, meetingId, text);
    if (scene === 'research') {
      for (const sid of slotIds) {
        scenes.writePromptFile(hubDataDir, meetingId, scene, text, sid);
      }
    }
    scenes.writePromptFile(hubDataDir, meetingId, scene, text);
  } catch (err) {
    logger.warn(`[switch-scene] write prompt files failed: ${err.message}`);
  }

  sendToRenderer('meeting-updated', { meeting: updated });
  return { ok: true, meeting: updated };
}

function registerMeetingIpc(ipcMain, deps) {
  const {
    getHubDataDir = () => null,
    getImmersiveByMeeting = () => ({}),
    getLastPersistedSessions = () => [],
    groupchat,
    meetingManager,
    scenes,
    sendToRenderer,
    sessionManager,
    sessionStore,
    stateStore,
  } = deps;

  function editMembers(ids, edit) {
    try {
      const owners = sessionManager._openOwners?.();
      return owners ? owners.editSessions(ids, edit, { allowOwn: true }) : edit();
    } catch (error) {
      return { ok: false, error: error.code || 'session-edit-failed', message: error.message };
    }
  }

  ipcMain.handle('get-immersive-mode', () => {
    return { immersive: false };
  });

  ipcMain.handle('save-immersive-mode', () => {
    return { ok: true };
  });

  ipcMain.handle('groupchat:set-participants', async (_e, { meetingId, participants } = {}) => {
    if (!meetingId) throw new Error('Missing meetingId');
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting) throw new Error(`Meeting not found: ${meetingId}`);
    if (!meeting.groupChat) throw new Error('Meeting is not a group chat');
    if (!Array.isArray(participants)) throw new Error(`participants must be array, got ${typeof participants}`);

    const max = Array.isArray(meeting.subSessions) ? meeting.subSessions.length : 0;
    const seen = new Set();
    for (const x of participants) {
      if (!Number.isInteger(x) || x < 0 || x >= max) {
        throw new Error(`Invalid group participant index: ${JSON.stringify(x)}`);
      }
      seen.add(x);
    }
    const validated = [...seen].sort((a, b) => a - b);

    meetingManager.setParticipants(meetingId, validated);

    let persistWarning = null;
    try {
      stateStore.save({
        version: 1,
        cleanShutdown: false,
        sessions: getLastPersistedSessions(),
        meetings: meetingManager.getAllMeetings(),
        immersiveByMeeting: getImmersiveByMeeting(),
      });
    } catch (err) {
      console.warn('[groupchat] set-participants persist failed:', err.message);
      persistWarning = `state.json persist failed: ${err.message} (meeting already persisted to per-meeting JSON)`;
    }

    const freshMeeting = meetingManager.getMeeting(meetingId);
    sendToRenderer('meeting-updated', { meeting: freshMeeting });
    return {
      ok: true,
      meeting: freshMeeting,
      ...(persistWarning ? { persistWarning } : {}),
    };
  });

  function updateMeetingFields(meetingId, fields) {
    if (typeof fields?.title === 'string' && !fields.autoTitleGenerated && deps.getTitleService?.()) {
      return deps.getTitleService().rename({ type: 'meeting', id: meetingId, title: fields.title }).then(() => {
        const { title: _title, titleRevision: _revision, userRenamed: _manual,
          autoTitlePending: _pending, autoTitleGenerated: _auto, ...rest } = fields;
        if (Object.keys(rest).length) {
          const updated = meetingManager.updateMeeting(meetingId, rest);
          if (updated) sendToRenderer('meeting-updated', { meeting: updated });
        }
        return true;
      });
    }
    const current = meetingManager.getMeeting(meetingId);
    if (fields?.autoTitleGenerated && current?.userRenamed) fields = { ...fields, ...require('../../core/title-metadata').titleMetadata(current) };
    const updated = meetingManager.updateMeeting(meetingId, withUserRenameFields(fields));
    if (updated) sendToRenderer('meeting-updated', { meeting: updated });
    return !!updated;
  }
  ipcMain.on('update-meeting', (_e, { meetingId, fields }) => {
    const result = updateMeetingFields(meetingId, fields);
    return result?.catch?.(error => sendToRenderer('session-persistence-error', { message: error.message }));
  });
  ipcMain.handle('update-meeting-sync', (_e, { meetingId, fields }) => updateMeetingFields(meetingId, fields));

  ipcMain.handle('get-scene-covenant', (_e, sceneKey) => {
    const sceneObj = scenes.getScene(sceneKey || 'research');
    return sceneObj ? sceneObj.defaultCovenant : '';
  });

  ipcMain.handle('get-research-covenant-template', () => scenes.COVENANT_RESEARCH);

  ipcMain.handle('switch-scene', (_e, { meetingId, scene, covenant } = {}) => {
    return switchScene({ meetingId, scene, covenant, deps });
  });

  ipcMain.handle('get-meetings', () => {
    return meetingManager.getAllMeetings();
  });

  // 会话还在：正在运行、在上次存盘的列表里，或会话文件读得出来。三样都没有才算丢失。
  const sessionExists = id => !!sessionManager.getSession?.(id)
    || (getLastPersistedSessions() || []).some(s => (s?.hubId || s?.id) === id)
    || !!sessionStore.loadSessionFile?.(id);

  // lost：界面上点的是「会话已丢失」那一行。
  ipcMain.handle('remove-meeting-sub', (_e, { meetingId, sessionId, lost } = {}) => editMembers([sessionId], () => {
    const meeting = meetingManager.getMeeting(meetingId);
    if (!meeting) return { ok: false, reason: 'meeting_not_found' };
    if(global.__deliveryEngine?.handles(meetingId) && global.__deliveryEngine.isBusy(meetingId))return {ok:false,reason:'当前交付任务尚未结束，请结束任务后再移除成员'};
    const subSessions = Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
    const removedIndex = subSessions.indexOf(sessionId);
    if (removedIndex < 0) return { ok: false, reason: 'not_member' };
    const exists = sessionExists(sessionId);
    if (lost === true && exists) return { ok: false, reason: 'member_available' };
    // 最后一位按会话还在的成员算：丢失的位置可以移除，但不能让群里只剩丢失的位置。
    if (meeting.groupChat && (subSessions.length <= 1
      || (exists && !subSessions.some(id => id !== sessionId && sessionExists(id))))) return { ok: false, reason: 'last_member' };

    if (meeting.groupChat && groupchat && typeof groupchat.getOrchestrator === 'function') {
      try {
        const state = groupchat.getOrchestrator(getHubDataDir(), meetingId).getState();
        if (state && state.currentMode && state.currentMode !== 'idle') {
          return { ok: false, reason: 'turn_in_progress' };
        }
      } catch (err) {
        console.warn('[groupchat] cannot verify turn state before member removal:', err && err.message);
        return { ok: false, reason: 'turn_state_unavailable' };
      }
    }

    const removed = meetingManager.removeSubSession(meetingId, sessionId);
    if (!removed) return { ok: false, reason: 'remove_failed' };

    if (Array.isArray(meeting.participants)) {
      meetingManager.setParticipants(
        meetingId,
        reindexParticipantsAfterRemoval(meeting.participants, removedIndex)
      );
    }
    if (Array.isArray(meeting.slotSpecs)) {
      const slotSpecs = meeting.slotSpecs.slice();
      if (removedIndex < slotSpecs.length) slotSpecs.splice(removedIndex, 1);
      meetingManager.setSlotSpecs(meetingId, slotSpecs);
    }
    if (meeting.serialWorkflow && typeof meeting.serialWorkflow === 'object') {
      const removedMemberId = meeting.slotSpecs && meeting.slotSpecs[removedIndex]
        ? meeting.slotSpecs[removedIndex].memberId
        : null;
      meetingManager.updateMeeting(meetingId, {
        serialWorkflow: reindexSerialWorkflowAfterRemoval(meeting.serialWorkflow, removedIndex, removedMemberId),
      });
    }

    // 丢失的成员只去掉群里的位置：盘上若有一份读不出来的会话文件，留着供找回。
    if (exists) {
      // 先登记删除：正在唤醒的成员（CLI 还没起）关不到，靠登记拦住随后的拉起，不留孤儿进程。
      sessionManager.markSessionDeleted?.(sessionId);
      sessionManager.closeSession(sessionId);
      stateStore.markRemovedSession?.(sessionId);
      sessionStore.deleteSessionFile?.(sessionId);
      sessionStore.cancelDirty?.(sessionId);
      // 休眠成员关闭时没有 session-closed：上次存盘的那份列表也要去掉它，否则下次保存又写回来。
      deps.forgetPersistedSession?.(sessionId);
    }

    const freshMeeting = meetingManager.getMeeting(meetingId);
    let persistWarning = null;
    try {
      stateStore.save({
        version: 1,
        cleanShutdown: false,
        sessions: getLastPersistedSessions(),
        meetings: meetingManager.getAllMeetings(),
        immersiveByMeeting: getImmersiveByMeeting(),
      });
    } catch (err) {
      console.warn('[groupchat] remove member persist failed:', err.message);
      persistWarning = `state.json persist failed: ${err.message}`;
    }
    sendToRenderer('meeting-updated', { meeting: freshMeeting });
    return {
      ok: true,
      meeting: freshMeeting,
      ...(persistWarning ? { persistWarning } : {}),
    };
  }));

  // 删除前把群聊文件、成员会话文件、群聊编排状态和记录复制进回收站。群聊文件先按内存里的最新内容写一次（落盘有 5 秒防抖）。
  function trashBeforeDelete(meetingId) {
    const dataDir = getHubDataDir();
    const meeting = meetingManager.getMeeting(meetingId);
    if (!dataDir || !meeting) return null;
    const path = require('node:path');
    const meetingStore = require('../../core/meeting-store.js');
    // 群聊文件按内存最新内容写一次；写盘失败一律阻断删除，绝不把盘上过期快照放进回收站（#3525）。
    try { meetingStore.saveMeetingFile(meetingId, meeting); }
    catch (error) { return require('../../core/meeting-trash.js').trashFailure(error, 'save'); }
    const subIds = meeting.subSessions || [];
    // 成员会话：防抖里没写的先写；写盘失败时按内存最新状态补写，仍失败则阻断删除，避免丢失末段对话。
    const missing = [];
    for (const sid of subIds) {
      const file = path.join(dataDir, 'sessions', `${sid}.json`);
      let flushError = null;
      try { sessionStore.flushDirtySync?.(sid); } catch (error) { flushError = error; }
      const live = sessionManager.getSession?.(sid);
      if (flushError) {
        if (live) {
          try { sessionStore.saveSessionFile(sid, { ...live, hubId: live.hubId || sid }); flushError = null; }
          catch (error) { flushError = error; }
        }
        if (flushError) return require('../../core/meeting-trash.js').trashFailure(flushError, 'save');
      }
      if (require('node:fs').existsSync(file)) continue;
      if (live) {
        try { sessionStore.saveSessionFile(sid, { ...live, hubId: live.hubId || sid }); }
        catch (error) { return require('../../core/meeting-trash.js').trashFailure(error, 'save'); }
      }
      if (!require('node:fs').existsSync(file)) missing.push(sid);
    }
    const members = subIds.map(sid => ({ sid, title: sessionManager.getSession?.(sid)?.title || sessionStore.loadSessionFile?.(sid)?.title || '' }));
    const toolOutputsDir = require('../../core/groupchat-tool-compact.js').toolOutputsDir(dataDir, meetingId);
    const toolOutputFiles = [];
    if (toolOutputsDir) {
      try {
        const fs = require('node:fs');
        if (fs.existsSync(toolOutputsDir) && !fs.lstatSync(toolOutputsDir).isSymbolicLink()) {
          for (const entry of fs.readdirSync(toolOutputsDir, { withFileTypes: true })) {
            if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith('.txt')) {
              toolOutputFiles.push(path.join(toolOutputsDir, entry.name));
            }
          }
        }
      } catch { /* 工具输出目录不可读时不阻断群聊备份 */ }
    }
    const files = [path.join(dataDir, 'meetings', `${meetingId}.json`), ...subIds.map(sid => path.join(dataDir, 'sessions', `${sid}.json`)),
      groupchat?.groupChatStatePath ? groupchat.groupChatStatePath(dataDir, meetingId) : null,
      path.join(dataDir, 'arena-prompts', `${meetingId}-transcript.md`),
      ...toolOutputFiles].filter(Boolean);
    try { groupchat?.flushPendingSave?.(dataDir, meetingId); return { ok: true, entry: require('../../core/meeting-trash.js').trashMeeting({ dataDir, meetingId, title: meeting.title, members, files, missing }) }; }
    catch (error) { return require('../../core/meeting-trash.js').trashFailure(error); }
  }

  // 「最近删除」：列出、恢复（放回原处并立即推送给界面刷新左侧列表，#3435）、彻底删除；过期（30 天）的在启动和打开列表时清掉。
  const trash = () => require('../../core/meeting-trash.js');
  const resolveMeetingStore = () => deps.meetingStore || require('../../core/meeting-store.js');
  try { if (getHubDataDir()) trash().sweepExpired(getHubDataDir()); } catch { /* 下次再清 */ }
  ipcMain.handle('meeting-trash:list', () => {
    try { return { ok: true, days: trash().TRASH_DAYS, items: trash().listTrash(getHubDataDir()) }; }
    catch (error) { return { ok: false, message: error.message, items: [] }; }
  });
  ipcMain.handle('meeting-trash:restore', async (_e, entryId) => {
    try {
      let manifest = null;
      try { manifest = trash().readManifest(getHubDataDir(), entryId); } catch { manifest = null; }
      if (manifest?.kind === 'session' && manifest.sessionId) return await restoreSessionEntry(entryId, manifest.sessionId);
      const result = trash().restoreTrash(getHubDataDir(), entryId);
      if (result?.ok) for (const id of result.restoredIds || []) stateStore?.unmarkRemoved?.(id);
      if (result?.ok && result.kind === 'session' && result.sessionId) return restoreSessionLive(result);
      if (result?.ok && result.meetingId) return restoreMeetingLive(result);
      const { draft: _draft, ...rest } = result || {};
      return rest;
    }
    catch (error) { return { ok: false, message: `恢复没有完成：${error.message}` }; }
  });
  // 删的是运行中的会话时，旧进程退出是异步的（复核 r2 P0-1）：先等它退净再放回文件，免得迟到的退出把刚恢复的会话又关掉；
  // 放回在跨 Hub 的会话锁内做，两个 Hub 同时恢复、或一边删一边恢复时不会交错（复核 r2 P1-5）。
  async function restoreSessionEntry(entryId, sid) {
    const gone = await require('./session-handlers').waitForSessionGone(sessionManager, sid, { timeoutMs: 8000 });
    if (!gone) return { ok: false, message: '这个会话的进程还在退出，过几秒再点「恢复」。' };
    const edit = () => {
      const result = trash().restoreTrash(getHubDataDir(), entryId);
      if (result?.ok) for (const id of result.restoredIds || []) stateStore?.unmarkRemoved?.(id);
      if (result?.ok) return restoreSessionLive(result);
      const { draft: _draft, ...rest } = result || {};
      return rest;
    };
    const owners = sessionManager._openOwners?.();
    return require('../../core/session-open-ownership').retryWhenOwnershipBusy(() => (owners ? owners.editSessions([sid], edit, { allowOwn: true }) : edit()));
  }
  // 单个会话从「最近删除」恢复（Issue #89 / #3435）：撤掉删除登记与草稿黑名单、放回草稿，读回会话记录推给界面，左侧立刻出现（不用重启）。
  function restoreSessionLive(result) {
    const sid = result.sessionId;
    const { draft, ...rest } = result;
    sessionManager.unmarkSessionDeleted?.(sid);
    try { sessionStore?.resumeSessionWrites?.(sid); } catch { /* 只影响之后的写入 */ }
    // 它若是负责人：删除时停掉的这一队重新可用（成员已回顶层，不会被吸回；复核 r4 P1-2）。
    try { global.__teamService?.onSessionRestored?.(sid); } catch (error) { console.warn('[team] 恢复会话后整理组队登记失败：', error.message); }
    let draftRestored = false;
    try { draftRestored = require('../../core/native-draft-store').unforgetSessionDraft(sid, draft); } catch (error) { console.warn('[trash] 草稿没有放回：', error.message); }
    let meta = null;
    try { meta = sessionStore?.loadSessionFile?.(sid) || null; } catch { meta = null; }
    if (meta) sendToRenderer('session-restored', { session: { ...meta, hubId: meta.hubId || sid } });
    else rest.note = `已恢复「${result.title}」，重启 Hub 后会出现在左侧。`;
    return { ...rest, draftRestored, live: !!meta };
  }
  // 群聊从「最近删除」恢复（#3435）：恢复成员会话写入登记并读回群聊与成员记录，立刻推给界面刷新左侧列表（不用重启）。
  function restoreMeetingLive(result) {
    const mid = result.meetingId;
    const { draft: _draft, ...rest } = result;
    let meeting = null;
    try { meeting = resolveMeetingStore().loadMeetingFile?.(mid) || null; } catch { meeting = null; }
    const memberIds = [...new Set([
      ...((Array.isArray(meeting?.subSessions) ? meeting.subSessions : [])),
      ...((result.restoredIds || []).filter(id => id && id !== mid)),
    ])];
    const memberMetas = [];
    for (const sid of memberIds) {
      sessionManager.unmarkSessionDeleted?.(sid);
      try { sessionStore?.resumeSessionWrites?.(sid); } catch { /* 只影响之后的写入 */ }
      try {
        const meta = sessionStore?.loadSessionFile?.(sid);
        if (meta) memberMetas.push({ ...meta, hubId: meta.hubId || sid, meetingId: meta.meetingId || mid });
      } catch { /* 缺少该成员文件时按 manifest 提示处理 */ }
    }
    if (meeting) {
      if (!meetingManager.getMeeting?.(mid)) {
        meetingManager.restoreMeeting?.({ ...meeting, id: meeting.id || mid, status: 'dormant' });
      }
      const restoredMeeting = meetingManager.getMeeting?.(mid) || { ...meeting, id: meeting.id || mid, status: 'dormant' };
      sendToRenderer('meeting-restored', {
        meeting: { ...restoredMeeting, id: restoredMeeting.id || mid, status: 'dormant' },
        sessions: memberMetas,
      });
    } else {
      rest.note = `已恢复「${result.title}」，重启 Hub 后会出现在左侧。`
        + (rest.note && rest.note.includes('其中 ') ? rest.note.slice(rest.note.indexOf('其中 ')) : '');
    }
    return { ...rest, live: !!meeting };
  }
  ipcMain.handle('meeting-trash:purge', (_e, entryId) => {
    try { return trash().purgeTrash(getHubDataDir(), entryId); }
    catch (error) { return { ok: false, message: `彻底删除没有完成：${error.message}` }; }
  });

  // 点 ✕ 耗时日志（负责人 #1215，真机 GD2 成员在答时点 ✕ 3.4 秒才出结论）：只记日志、不改行为。
  // 总耗时超过 SUSPEND_SLOW_MS 时 console.warn 一行：预检、retire、各成员 suspendSession 各用多少毫秒，
  // 以及主进程事件循环延迟（monitorEventLoopDelay，统计的是上一次点 ✕ 以来这段时间，max 大说明主进程当时被别的事占着）。
  let loopDelay = null;
  try { loopDelay = require('node:perf_hooks').monitorEventLoopDelay({ resolution: 20 }); loopDelay.enable(); } catch { loopDelay = null; }
  const loopDelayNow = () => {
    if (!loopDelay) return null;
    const out = { maxMs: Math.round(loopDelay.max / 1e6), p99Ms: Math.round(loopDelay.percentile(99) / 1e6), meanMs: Math.round(loopDelay.mean / 1e6) };
    loopDelay.reset();
    return out;
  };
  const SUSPEND_SLOW_MS = 200;
  const logSlowSuspend = (meetingId, t, outcome) => {
    const total = Date.now() - t.start;
    const loop = loopDelayNow();
    if (total <= SUSPEND_SLOW_MS && !(loop && loop.maxMs > SUSPEND_SLOW_MS)) return;
    const members = (t.members || []).map(m => `${m.sessionId}=${m.ms}ms${m.ok ? '' : '(没睡成)'}`).join(' ');
    console.warn(`[suspend-meeting] 慢：${meetingId} 共 ${total}ms；预检 ${t.precheck ?? '-'}ms；retire ${t.retire ?? '-'}ms；`
      + `成员 suspendSession ${members || '-'}；结果 ${outcome}；主进程事件循环延迟（上次以来）`
      + (loop ? `最大 ${loop.maxMs}ms、p99 ${loop.p99Ms}ms、平均 ${loop.meanMs}ms` : '未知'));
  };
  ipcMain.handle('suspend-meeting', (_e, meetingId) => {
    if (!isValidMeetingId(meetingId)) return { ok: false, error: 'invalid-meeting-id', message: '缺少有效会议室 ID' };
    const reason = 'user-suspend-meeting';
    const t = { start: Date.now() };
    // 先看全员能不能休眠：有一位不能（还没开始对话、这一轮还在答等），就谁都不动，交付流程也不停（负责人 #1099 P0-1）。
    const pre = require('../../core/meeting-room-suspend.js').precheckMeetingSuspend(meetingId, { meetingManager, sessionManager, reason });
    t.precheck = Date.now() - t.start;
    if (pre.blocked.length) {
      logSlowSuspend(meetingId, t, `预检拦下 ${pre.blocked.map(b => `${b.sessionId}:${b.error}`).join(',')}`);
      return { ok: true, meetingId, reason, suspended: [], skipped: pre.skipped, blocked: pre.blocked, meetingDormant: false, untouched: true };
    }
    const engine = global.__deliveryEngine?.handles(meetingId) ? global.__deliveryEngine : null;
    let retired = null;
    const retireAt = Date.now();
    try { if (engine) retired = engine.retire(meetingId); }
    catch(error){ t.retire = Date.now() - retireAt; logSlowSuspend(meetingId, t, 'retire 失败'); return {ok:false,error:'delivery-stop-failed',message:error.message};}
    t.retire = Date.now() - retireAt;
    t.members = [];
    const result = suspendMeetingRoom(meetingId, { meetingManager, sessionManager, sendToRenderer, reason, timings: t.members });
    // 群关成了：在途的小队任务一并停下（#3079 审查 P1-2：正在唤醒成员时关群，唤醒完不能再接着派工）。
    if (result?.meetingDormant) { try { global.__squadEngine?.stop?.(meetingId, { quiet: true }); } catch (error) { console.warn('[suspend-meeting] 小队没能停下:', error.message); } }
    // 检查和真休眠之间仍可能有成员没睡成（结束进程失败等）：群聊没关成，就把交付流程原样接回去，不留暂停和退役标记。
    if (engine && !result?.meetingDormant) { try { engine.unretire(meetingId, retired); } catch (error) { console.warn('[suspend-meeting] 交付流程没能接回:', error.message); } }
    logSlowSuspend(meetingId, t, result?.meetingDormant ? '全部休眠' : `没关成 blocked=${(result?.blocked || []).length}`);
    return result;
  });

  // 删除群聊 = 永久删掉群聊记录、成员会话和历史：必须带用户确认（{ confirmed: true }，界面在确认框点了「永久删除」才带），
  // 不带一律不删（负责人 #1075，反馈 #775「群聊从目录消失、找不回」：顶栏 ✕ 写着「关闭会议室」却直接删）。
  ipcMain.handle('close-meeting', async (_e, meetingId, options = {}) => {
    if (options?.confirmed !== true) return { ok: false, error: 'confirm-required', message: '删除群聊要先在确认框里确认，这次什么都没删。' };
    // 成员会话的在途异步写和防抖里的新内容先落定（不阻塞主线程、不和异步写抢标题备份锁），回收站里才是最新版（负责人 #1109 P1-1）。
    // 群聊自己的在途写也一样（2026-12-30）：不等它，收进「最近删除」的可能是旧内容。
    await Promise.all([...(meetingManager.getMeeting(meetingId)?.subSessions || []).map(sid =>
      Promise.resolve(sessionStore.flushDirty?.(sid)).catch(error => console.warn('[close-meeting] 成员会话没能先写盘:', sid, error?.message || error))),
    require('../../core/meeting-store.js').flushDirty(meetingId).catch(error => console.warn('[close-meeting] 群聊没能先写盘:', meetingId, error?.message || error))]);
    return closeMeetingConfirmed(meetingId);
  });
  const closeMeetingConfirmed = meetingId => editMembers(meetingManager.getMeeting(meetingId)?.subSessions || [], () => {
    // 先收进「最近删除」（可恢复 30 天，core/meeting-trash.js）；收不进去就整件不删（负责人 #1075 方案 A）。
    const trashed = trashBeforeDelete(meetingId);
    if (trashed && trashed.ok === false) return trashed;
    if(global.__deliveryEngine?.handles(meetingId))global.__deliveryEngine.retire(meetingId);
    const subIds = meetingManager.closeMeeting(meetingId);
    if (!subIds) return false;
    for (const sid of subIds) {
      sessionManager.markSessionDeleted?.(sid);
      sessionManager.closeSession(sid);
      stateStore.markRemovedSession(sid);
      sessionStore.deleteSessionFile(sid);
      sessionStore.cancelDirty(sid);
      deps.forgetPersistedSession?.(sid);
    }
    groupchat.cleanup?.(deps.getHubDataDir(), meetingId);
    stateStore.markRemovedMeeting(meetingId);
    deps.deleteImmersiveByMeeting?.(meetingId);
    sendToRenderer('meeting-closed', { meetingId });
    return true;
  });
}

module.exports = {
  isValidMeetingId,
  reindexParticipantsAfterRemoval,
  reindexSerialWorkflowAfterRemoval,
  registerMeetingIpc,
  switchScene,
  withUserRenameFields,
};
