'use strict';

const { validateUserTitle, titleMetadata, preserveTitleMetadata } = require('../core/title-metadata');
const { isAiKind } = require('../core/ai-kinds');
// 和 renderer persistWorkscene 的保留白名单一致：AI 会话（含 -resume 变体）与群聊成员才跨重启保留。
const persistedKind = s => !!s && (!!s.meetingId || isAiKind(s.kind) || (typeof s.kind === 'string' && s.kind.endsWith('-resume')));

function createTitleService(deps) {
  const { sessionManager, meetingManager, sessionStore, meetingStore, stateStore, sendToRenderer = () => {} } = deps;
  const queues = new Map();
  // 改名已落定后通知订阅方（组队把团队记录里的成员名同步过去，#1684）；订阅方出错不影响改名本身。
  const notifyRenamed = (id, title) => {
    try { deps.onSessionRenamed?.(id, title); }
    catch (error) { console.warn('[title] 改名后通知失败：', error?.message || error); }
  };
  async function commit({ type, id, title }) {
    if (!['session', 'meeting'].includes(type) || typeof id !== 'string' || !/^[\w-]{1,128}$/.test(id)) throw new Error('会话或群聊标识无效');
    title = validateUserTitle(title);
    const live = type === 'session' ? sessionManager.getSession(id) : meetingManager.getMeeting(id);
    const base = live || (type === 'session' && deps.getLastPersistedSessions().find(record => (record.hubId || record.id) === id));
    if (!base) throw new Error('会话或群聊不存在');
    const native = type === 'session' && (sessionManager.getNativeCodex?.(id) || sessionManager.getNativeClaude?.(id));
    if (base.readOnly || native?.control?.shared && native.control.role !== 'controller') throw new Error('只读会话不能重命名');
    // 纯终端会话（powershell 等非 AI、不在群聊里的）设计上不跨重启保留（renderer persistWorkscene 同一口径）：
    // 改名只改内存，不落盘。2026-11-28 黄区：改过名的终端以前会被这里写进 sessions/，平常重启偶尔留下、手动更新后又被清掉，前后不一致。
    if (type === 'session' && live && !persistedKind(live)) {
      const renamed = sessionManager.renameSession?.(id, title, { userRenamed: true }) || { ...live, title, userRenamed: true };
      sendToRenderer('session-updated', { session: { ...renamed, id } });
      notifyRenamed(id, renamed.title);
      return { ok: true, record: { id, title: renamed.title, userRenamed: true } };
    }
    const store = type === 'session' ? sessionStore : meetingStore;
    const record = await store.withWriteLock(id, () => stateStore.commitTitle({ type, id, base, title,
      getBase: () => {
        // 重启后没打开过的群聊，内存里的对话记录还是空的；先读进来，否则下面整份写回会清空磁盘上的历史（2026-12-04）。
        if (type === 'meeting') meetingManager.loadTimelineLazy?.(id);
        let current = type === 'session' ? sessionManager.getSession(id) : meetingManager.getMeeting(id);
        // 仍没读进来（文件读失败后的冷却期等）：内存里的空记录不能参与合并，记录字段以磁盘备份为准（2026-12-04 审查）。
        if (type === 'meeting' && current && meetingManager.isTimelineLoaded?.(id) === false) {
          const { _timeline, _cursors, _nextIdx, ...rest } = current;
          current = rest;
        }
        const kept = type === 'session' ? deps.getLastPersistedSessions().find(row => (row.hubId || row.id) === id) : null;
        if (!current && !kept) return null;
        const backup = type === 'session' ? store.loadSessionFile(id, { strict: true }) : store.loadMeetingFile(id, { strict: true });
        return preserveTitleMetadata(current ? { ...backup, ...current } : { ...kept, ...backup }, backup);
      },
      writeBackup: value => {
        // 群聊整份写回也过「记录不缩短」守卫，和防抖写盘同一道关（2026-12-04 审查）。
        const saved = type === 'session' ? store.saveSessionFile(id, value) : store.saveMeetingFile(id, store.mergeForWrite(id, store.loadMeetingFile(id) || {}, value));
        if (saved === false) throw new Error('标题版本已更新，名称未保存，请重试');
      },
      guard: run => {
        const owners = type === 'session' && sessionManager._openOwners?.();
        return owners ? owners.editSessions([id], run, { allowOwn: !!sessionManager.getSession(id) }) : run();
      },
    }));
    const patch = titleMetadata(record);
    if (type === 'session') {
      if (sessionManager.getSession(id)) sessionManager.updateSessionMeta(id, patch);
      const rows = deps.getLastPersistedSessions();
      deps.setLastPersistedSessions(rows.some(row => (row.hubId || row.id) === id)
        ? rows.map(row => (row.hubId || row.id) === id ? { ...row, ...patch } : row)
        : [...rows, { ...record, hubId: id }]);
      sendToRenderer('session-updated', { session: { ...(sessionManager.getSession(id) || record), ...patch, id } });
      notifyRenamed(id, record.title || title);
    } else {
      meetingManager.updateMeeting(id, patch);
      deps.setLastPersistedMeetings(deps.getLastPersistedMeetings().map(row => row.id === id ? { ...row, ...patch } : row));
      sendToRenderer('meeting-updated', { meeting: meetingManager.getMeeting(id) });
    }
    let nativeRename;
    const claude = type === 'session' && sessionManager.getNativeClaude?.(id);
    if (claude) {
      try { await claude.rename(title); }
      catch (error) { nativeRename = { status: 'failed', message: error.message }; }
    }
    return { ok: true, record: { id, ...patch }, ...(nativeRename ? { nativeRename } : {}) };
  }
  function rename(request) {
    const key = request?.type + ':' + request?.id;
    const task = (queues.get(key) || Promise.resolve()).catch(() => {}).then(() => commit(request || {}));
    queues.set(key, task);
    const clean = () => { if (queues.get(key) === task) queues.delete(key); };
    task.then(clean, clean);
    return task;
  }
  return { rename };
}
module.exports = { createTitleService };
