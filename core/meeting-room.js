const { v4: uuid } = require('uuid');
const meetingStore = require('./meeting-store');
const { normalizeReplyMode, normalizeRelayOrder } = require('./groupchat-relay');

// scene 白名单 (与 core/group-chat-scenes.js SCENE_REGISTRY keys 同步)
//   2026-05-04 maintainer: 'dev' 加入 (plan-dev-scenario.md MVP)
//   2026-09-30 'writing' 加入：写作 Tab 的「新文章」一键创建写作群聊
const MEETING_MODES = ['general', 'research', 'dev', 'writing'];

// 模式 → 房名前缀。前端 +号菜单点击两模式入口时透传 mode,createMeeting 据此生成
// 自带语义的房名(每模式独立计数,后期允许用户重命名)。未传 mode 时默认 'general' 走
// 通用 AI 群聊路径,保持向后兼容(老调用 createMeeting() 不会炸)。
// 2026-05-05 maintainer：前缀从历史 "X 群聊" 简化为 "X"，避免侧边栏 ~12 字符上限截断编号。
//   协作语义已由群聊标题 + sub session 头像承载。
const MODE_TITLE_PREFIX = {
  general: '通用',
  research: '投研',
  dev: '开发',
  writing: '写作',
};

function cloneSerialWorkflow(workflow) {
  if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) return null;
  return JSON.parse(JSON.stringify(workflow));
}

// AI 编排模式（2026-10-04）：只存静态身份与设置；进度账本在 task-docs/<群>/orchestration/。
function cloneOrchestration(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.enabled !== true) return null;
  return JSON.parse(JSON.stringify(value));
}

function normalizeMemberPermissionMode(value) {
  return value === 'open' || value === 'safe' ? value : null;
}

function ensureStableSlotSpecs(slotSpecs, subSessions) {
  const count = Array.isArray(subSessions) ? subSessions.length : 0;
  const specs = Array.isArray(slotSpecs) ? slotSpecs.map(spec => ({ ...(spec || {}) })) : [];
  const used = new Set();
  let nextMemberNumber = Math.max(0, ...specs.map(spec => {
    const match = /^m(\d+)$/.exec(String(spec && spec.memberId || ''));
    return match ? Number(match[1]) : 0;
  })) + 1;
  for (let index = 0; index < count; index += 1) {
    if (!specs[index]) specs[index] = {};
    let memberId = typeof specs[index].memberId === 'string' ? specs[index].memberId.trim() : '';
    if (!memberId || used.has(memberId)) {
      while (used.has(`m${nextMemberNumber}`)) nextMemberNumber += 1;
      memberId = `m${nextMemberNumber}`;
      nextMemberNumber += 1;
    }
    specs[index].memberId = memberId;
    used.add(memberId);
  }
  return specs;
}

// 内部运行标记只在主进程里用，不随群聊对象发给界面、写进 state.json（2026-12-03）。
// 群级「回答来源」（2026-12-06）：'file' = 卡片成员也写回答文件；'transcript' = 旧的记录直取逃生口；其他 = 默认（卡片直取）。
function normalizeAnswerSource(value) { return value === 'file' || value === 'transcript' ? value : null; }

function publicFields(m) {
  const {
    _timelineLoaded, _timelineLoadFailedAt, _timelineUnsavedWarned,
    _rawCorruptTitle, _rawCorruptSubSessions,
    _replyModeFromState, _relayOrderFromState, _replyModeModified, _relayOrderModified,
    ...rest
  } = m;
  return rest;
}

class MeetingRoomManager {
  constructor() {
    this.meetings = new Map();
    // 各模式独立计数,跨模式不共享
    this._counters = { general: 0, research: 0, dev: 0, writing: 0 };
    this._changeListeners = new Set();
  }

  onChanged(listener) {
    if (typeof listener !== 'function') return () => {};
    this._changeListeners.add(listener);
    return () => this._changeListeners.delete(listener);
  }

  _emitChanged(event) {
    for (const listener of this._changeListeners) {
      try { listener(event); } catch {}
    }
  }

  createMeeting(opts = {}) {
    const id = uuid();
    const mode = MODE_TITLE_PREFIX[opts.mode] ? opts.mode : 'general';
    const titlePrefix = 'AI 群聊';
    const seq = ++this._counters[mode];
    // meeting-create-modal（2026-05-05 maintainer）：用户在 Modal 房名输入框填了非空字符串
    //   则用用户的（trim 后），否则走默认编号 title。modal 留空 = undefined，向后兼容。
    const customTitle = typeof opts.title === 'string' ? opts.title.trim() : '';
    const userRenamed = customTitle ? true : !!opts.userRenamed;
    const meeting = {
      id,
      type: 'meeting',
      creationPending: opts.creationPending === true,
      title: customTitle || `${titlePrefix} #${seq}`,
      userRenamed,
      autoTitlePending: opts.autoTitlePending !== undefined ? !!opts.autoTitlePending : !userRenamed,
      autoTitleGenerated: !!opts.autoTitleGenerated,
      subSessions: [],
      layout: 'focus',
      focusedSub: null,
      syncContext: false,
      sendTarget: 'all',
      createdAt: Date.now(),
      lastMessageTime: Date.now(),
      lastCompletedAt: null,
      pinned: false,
      bottomed: false,
      status: 'idle',
      lastScene: 'free_discussion',
      scene: MEETING_MODES.includes(mode) ? mode : 'general',
      ...require('./group-scene-hint').sceneHintFields(opts.sceneHint),
      covenantText: '',
      groupChat: true,
      groupMode: typeof opts.groupMode === 'string' ? opts.groupMode : 'deliberation',
      groupRecentRawN: Number.isInteger(opts.groupRecentRawN) ? opts.groupRecentRawN : 5,
      completionNotificationEnabled: opts.completionNotificationEnabled === true,
      workspace: typeof opts.workspace === 'string' ? opts.workspace : null,
      workspaceLabel: typeof opts.workspaceLabel === 'string' ? opts.workspaceLabel : null,
      // meeting-create-modal（2026-05-01）：用户在 Modal 选定的 slots 列表，
      //   形如 [{ index, kind, model }, ...]。subSessions 数组顺序与 slot index 同步，
      //   slotSpecs 保留 kind/model 是为了"再来一次"或诊断信息。
      slotSpecs: Array.isArray(opts.slotSpecs) ? ensureStableSlotSpecs(opts.slotSpecs, opts.slotSpecs) : null,
      mode: 'free',
      // free-mode（2026-05-04）：自由模式参与者 slot 列表，默认全员勾选
      participants: Array.isArray(opts.participants) ? opts.participants.slice() : [0, 1, 2],
      serialWorkflow: cloneSerialWorkflow(opts.serialWorkflow),
      orchestration: cloneOrchestration(opts.orchestration),
      answerSource: normalizeAnswerSource(opts.answerSource),
      memberPermissionMode: normalizeMemberPermissionMode(opts.memberPermissionMode),
      replyMode: normalizeReplyMode(opts.replyMode),
      relayOrder: normalizeRelayOrder(opts.relayOrder),
    };
    // Hub Timeline phase 1 (in-memory only)
    meeting._timeline = [];
    meeting._cursors = {};
    meeting._nextIdx = 0;
    // 新建的群聊记录就在内存里，空就是真的空；重启恢复的群聊要等 loadTimelineLazy 读盘后才算已加载（2026-12-03）。
    meeting._timelineLoaded = true;
    this.meetings.set(id, meeting);
    this._emitChanged({ type: 'created', meetingId: id });
    return { ...publicFields(meeting), slotSpecs: meeting.slotSpecs ? meeting.slotSpecs.slice() : null };
  }

  // free-mode（2026-05-04）：切换 meeting 级模式 'pilot' ⇄ 'free'。
  //   直接写回 Map 原始对象（getMeeting 返回浅拷贝，对其赋值不写回 Map）。
  //   切到 free 且 participants 未初始化 → 默认全选 [0,1,2]。
  setMeetingMode(meetingId, mode) {
    const m = this.meetings.get(meetingId);
    if (!m) return null;
    if (!['pilot', 'free'].includes(mode)) {
      throw new Error(`Invalid meeting mode: ${mode}`);
    }
    m.mode = mode;
    if (mode === 'free' && m.participants === null) {
      m.participants = [0, 1, 2];
    }
    meetingStore.markDirty(meetingId, {
      _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: m._timelineLoaded === true,
      slotSpecs: m.slotSpecs,
      mode: m.mode, participants: m.participants,
    });
    return { ...publicFields(m), subSessions: [...m.subSessions], mode: m.mode, participants: Array.isArray(m.participants) ? [...m.participants] : null };
  }

  // free-mode（2026-05-04）：设置自由模式参与者列表。
  //   接受空数组（Q11=A：尊重用户清空）。
  setParticipants(meetingId, participants) {
    const m = this.meetings.get(meetingId);
    if (!m) return null;
    m.participants = Array.isArray(participants) ? participants : null;
    meetingStore.markDirty(meetingId, {
      _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: m._timelineLoaded === true,
      slotSpecs: m.slotSpecs,
      mode: m.mode, participants: m.participants,
    });
    return { ...publicFields(m), subSessions: [...m.subSessions], mode: m.mode, participants: Array.isArray(m.participants) ? [...m.participants] : null };
  }

  // meeting-create-modal（2026-05-01）：Modal 创建完所有 slot 后调用，
  //   把 slot 规格写到 meeting + 触发 timeline JSON 落盘。
  setSlotSpecs(meetingId, slotSpecs) {
    const m = this.meetings.get(meetingId);
    if (!m) return null;
    m.slotSpecs = Array.isArray(slotSpecs) ? slotSpecs.slice() : null;
    meetingStore.markDirty(meetingId, {
      _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: m._timelineLoaded === true,
      slotSpecs: m.slotSpecs,
    });
    return { ...publicFields(m), subSessions: [...m.subSessions], slotSpecs: m.slotSpecs ? m.slotSpecs.slice() : null };
  }

  getMeeting(id) {
    const m = this.meetings.get(id);
    return m ? {
      ...publicFields(m),
      subSessions: [...m.subSessions],
      _timeline: [...m._timeline],
      _cursors: { ...m._cursors },
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs.slice() : null,
      // 2026-05-05 maintainer：fallback 从 'pilot' 改 'free'（与新建路径一致），主驾入口废弃。
      mode: ['pilot', 'free'].includes(m.mode) ? m.mode : 'free',
      groupChat: !!m.groupChat,
      groupMode: m.groupMode || 'deliberation',
      groupRecentRawN: Number.isInteger(m.groupRecentRawN) ? m.groupRecentRawN : 5,
      userRenamed: !!m.userRenamed,
      autoTitlePending: !!m.autoTitlePending,
      autoTitleGenerated: !!m.autoTitleGenerated,
      participants: Array.isArray(m.participants) ? [...m.participants] : null,
      serialWorkflow: cloneSerialWorkflow(m.serialWorkflow),
      orchestration: cloneOrchestration(m.orchestration),
      replyMode: normalizeReplyMode(m.replyMode),
      relayOrder: normalizeRelayOrder(m.relayOrder),
    } : null;
  }

  getAllMeetings() {
    return Array.from(this.meetings.values()).map(m => ({
      ...publicFields(m),
      subSessions: [...m.subSessions],
      _timeline: [...m._timeline],
      _cursors: { ...m._cursors },
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs.slice() : null,
      // 2026-05-05 maintainer：fallback 从 'pilot' 改 'free'（与新建路径一致），主驾入口废弃。
      mode: ['pilot', 'free'].includes(m.mode) ? m.mode : 'free',
      groupChat: !!m.groupChat,
      groupMode: m.groupMode || 'deliberation',
      groupRecentRawN: Number.isInteger(m.groupRecentRawN) ? m.groupRecentRawN : 5,
      userRenamed: !!m.userRenamed,
      autoTitlePending: !!m.autoTitlePending,
      autoTitleGenerated: !!m.autoTitleGenerated,
      participants: Array.isArray(m.participants) ? [...m.participants] : null,
      serialWorkflow: cloneSerialWorkflow(m.serialWorkflow),
      orchestration: cloneOrchestration(m.orchestration),
      replyMode: normalizeReplyMode(m.replyMode),
      relayOrder: normalizeRelayOrder(m.relayOrder),
    }));
  }

  // Compact, read-only records for the development workbench. Do not copy the
  // full chat timeline into every snapshot, or let an unrelated damaged field
  // make all tasks disappear. Each workflow clone has its own error boundary.
  getDevWorkbenchRecord(id) {
    const m = this.meetings.get(id);
    if (!m || typeof m !== 'object') return null;
    let serialWorkflow = null, metadataError = '';
    try { serialWorkflow = cloneSerialWorkflow(m.serialWorkflow); }
    catch (error) { metadataError = '流程配置无法读取：' + error.message; }
    if (!Array.isArray(m.subSessions)) metadataError ||= '成员记录格式异常，请进入群聊检查';
    return {
      id, title: m.title, scene: m.scene, groupChat: !!m.groupChat,
      workspace: m.workspace, workspaceLabel: m.workspaceLabel,
      createdAt: m.createdAt, lastMessageTime: m.lastMessageTime, lastCompletedAt: m.lastCompletedAt,
      pinned: !!m.pinned, bottomed: !!m.bottomed && !m.pinned,
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs.map(s => s && { memberId: s.memberId, kind: s.kind }) : [],
      subSessions: Array.isArray(m.subSessions) ? m.subSessions.slice() : [],
      serialWorkflow, metadataError,
    };
  }

  // Read-only { id, subSessions } view for membership repair. The arrays are
  // the live ones: callers must not mutate them.
  getMeetingMemberships() {
    return Array.from(this.meetings.values(), m => ({ id: m.id, subSessions: m.subSessions }));
  }

  // Ids of meetings whose member list contains this session, in the same order
  // as getDevWorkbenchRecords(). Read-only and clone-free: it runs for every
  // session-updated event, where cloning every workflow cost ~2 ms per call.
  getMeetingIdsForSession(sessionId) {
    const ids = [];
    for (const [id, m] of this.meetings) {
      if (m && typeof m === 'object' && Array.isArray(m.subSessions) && m.subSessions.includes(sessionId)) ids.push(id);
    }
    return ids;
  }

  getDevWorkbenchRecords() {
    return Array.from(this.meetings.keys(), id => this.getDevWorkbenchRecord(id)).filter(Boolean);
  }

  // Search indexing needs meeting metadata but must not clone every timeline
  // onto Electron's main thread for each query. The worker reads authoritative
  // timeline files itself; this compact snapshot only overlays live titles,
  // workspace labels and member identities.
  getSearchMetadata() {
    return Array.from(this.meetings.values()).map(m => ({
      id: m.id,
      title: m.title,
      scene: m.scene,
      workspace: m.workspace || null,
      workspaceLabel: m.workspaceLabel || null,
      subSessions: Array.isArray(m.subSessions) ? m.subSessions.slice() : [],
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs.slice() : null,
      groupChat: !!m.groupChat,
      lastMessageTime: typeof m.lastMessageTime === 'number' ? m.lastMessageTime : null,
      lastCompletedAt: typeof m.lastCompletedAt === 'number' ? m.lastCompletedAt : null,
      updatedAt: typeof m.updatedAt === 'number' ? m.updatedAt : null,
    }));
  }

  getPersistedRawFields(id) {
    const m = this.meetings.get(id);
    if (!m) return null;
    const out = {};
    if (m._rawCorruptTitle !== undefined) out.title = m._rawCorruptTitle;
    if (m._rawCorruptSubSessions !== undefined) out.subSessions = m._rawCorruptSubSessions;
    return Object.keys(out).length ? out : null;
  }

  getAllMeetingsForPersist() {
    return this.getAllMeetings().map(m => {
      const raw = this.getPersistedRawFields(m.id);
      return raw ? { ...m, ...raw } : m;
    });
  }

  addSubSession(meetingId, sessionId) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return null;
    delete m._rawCorruptSubSessions;
    if (m.subSessions.includes(sessionId)) {
      // Already a member: idempotent, cursor preserved (regardless of capacity)
      return { ...publicFields(m), subSessions: [...m.subSessions], _timeline: [...m._timeline], _cursors: { ...m._cursors } };
    }
    if (!m.groupChat && m.subSessions.length >= 3) return null;
    m.subSessions.push(sessionId);
    if (!(sessionId in m._cursors)) {
      m._cursors[sessionId] = 0; // new join: see full history
    }
    m.lastMessageTime = Date.now();
    // T11 fix: persist cursor change so membership/cursors survive restart.
    meetingStore.markDirty(meetingId, m);
    return { ...publicFields(m), subSessions: [...m.subSessions], _timeline: [...m._timeline], _cursors: { ...m._cursors } };
  }

  removeSubSession(meetingId, sessionId) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return null;
    delete m._rawCorruptSubSessions;
    // 成员规格（slotSpecs）、自由模式参与者（participants）按 subSessions 的下标对齐：删人时一起删、一起前移。
    // 侧栏关会话（main.js onSessionClosed）只走这里；漏了会让后一位成员顶到前一位的规格上，继承它的「讨论群里可写」（复核 d6be230b3 P0-4）。
    // 群里「移除成员」（main/ipc/meeting-handlers.js）随后按删前快照再算一遍，结果相同，不会删两次。
    const removedIndex = m.subSessions.indexOf(sessionId);
    let removedMemberId = null;
    if (removedIndex >= 0) {
      removedMemberId = m.slotSpecs?.[removedIndex]?.memberId || null;
      if (Array.isArray(m.slotSpecs) && removedIndex < m.slotSpecs.length) { m.slotSpecs = m.slotSpecs.slice(); m.slotSpecs.splice(removedIndex, 1); }
      if (Array.isArray(m.participants)) m.participants = m.participants.filter(i => i !== removedIndex).map(i => (i > removedIndex ? i - 1 : i));
    }
    if (Array.isArray(m.relayOrder)) {
      m.relayOrder = normalizeRelayOrder(m.relayOrder.filter(tok => tok !== sessionId && (!removedMemberId || tok !== removedMemberId)));
      m._relayOrderModified = true;
    }
    m.subSessions = m.subSessions.filter(id => id !== sessionId);
    delete m._cursors[sessionId];
    if (m.focusedSub === sessionId) m.focusedSub = m.subSessions[0] || null;
    if (m.sendTarget === sessionId) m.sendTarget = 'all';
    // T11 fix: persist cursor removal so stale cursors don't reappear after restart.
    meetingStore.markDirty(meetingId, m);
    return { ...publicFields(m), subSessions: [...m.subSessions], _timeline: [...m._timeline], _cursors: { ...m._cursors } };
  }

  updateMeeting(meetingId, fields) {
    const m = this.meetings.get(meetingId);
    if (!m) return null;
    if (fields.scene && !MEETING_MODES.includes(fields.scene)) {
      throw new Error(`Invalid scene value: '${fields.scene}'. Allowed: ${MEETING_MODES.join(', ')}`);
    }
    const allowed = [
      'title', 'titleRevision', 'layout', 'focusedSub', 'syncContext', 'sendTarget', 'pinned', 'bottomed',
      'lastMessageTime', 'lastCompletedAt', 'status', 'lastScene', 'scene', 'covenantText',
      'userRenamed', 'autoTitlePending', 'autoTitleGenerated',
      'serialWorkflow', 'workspace', 'workspaceLabel',
      'completionNotificationEnabled', 'orchestration', 'creationPending', 'answerSource', 'memberPermissionMode',
      'replyMode', 'relayOrder',
    ];
    for (const key of allowed) {
      if (key in fields) {
        m[key] = key === 'serialWorkflow' ? cloneSerialWorkflow(fields[key])
          : key === 'orchestration' ? cloneOrchestration(fields[key])
          : key === 'answerSource' ? normalizeAnswerSource(fields[key])
          : key === 'memberPermissionMode' ? normalizeMemberPermissionMode(fields[key])
          : key === 'replyMode' ? normalizeReplyMode(fields[key])
          : key === 'relayOrder' ? normalizeRelayOrder(fields[key]) : fields[key];
      }
    }
    if ('replyMode' in fields) m._replyModeModified = true;
    if ('relayOrder' in fields) m._relayOrderModified = true;
    if ('title' in fields && typeof fields.title === 'string') delete m._rawCorruptTitle;
    // Placement is a three-state choice: top / normal / bottom.  Normalize at
    // the authoritative manager too, so non-renderer callers cannot persist an
    // impossible meeting that is both pinned and bottomed.
    if (fields.pinned === true) m.bottomed = false;
    else if (fields.bottomed === true) m.pinned = false;
    // 串行工作流配置变更必须落盘（updateMeeting 默认不 markDirty）；传完整 meeting 快照，
    //   避免新群聊首次 markDirty 时 prev 残缺导致 title/subSessions 被默认值覆盖。
    if ('title' in fields || 'userRenamed' in fields || 'autoTitlePending' in fields || 'autoTitleGenerated' in fields
        || 'serialWorkflow' in fields || 'workspace' in fields || 'workspaceLabel' in fields
        || 'lastMessageTime' in fields || 'lastCompletedAt' in fields
        || 'completionNotificationEnabled' in fields || 'orchestration' in fields
        || 'pinned' in fields || 'bottomed' in fields || 'answerSource' in fields || 'memberPermissionMode' in fields
        || 'replyMode' in fields || 'relayOrder' in fields) {
      meetingStore.markDirty(meetingId, m);
    }
    if ('status' in fields || 'answerSource' in fields || 'memberPermissionMode' in fields || 'serialWorkflow' in fields || 'orchestration' in fields
        || 'replyMode' in fields || 'relayOrder' in fields) {
      this._emitChanged({ type: 'updated', meetingId });
    }
    return {
      ...publicFields(m),
      subSessions: [...m.subSessions],
      serialWorkflow: cloneSerialWorkflow(m.serialWorkflow),
      orchestration: cloneOrchestration(m.orchestration),
      replyMode: normalizeReplyMode(m.replyMode),
      relayOrder: normalizeRelayOrder(m.relayOrder),
    };
  }

  closeMeeting(meetingId) {
    const m = this.meetings.get(meetingId);
    if (!m) return null;
    const subIds = [...m.subSessions];
    this.meetings.delete(meetingId);
    // T12 fix: cancel any pending dirty flush before deleting file,
    // otherwise the 5s timer would resurrect the deleted file as a "ghost"
    meetingStore.cancelDirty(meetingId);
    meetingStore.deleteMeetingFile(meetingId);
    this._emitChanged({ type: 'closed', meetingId });
    return subIds;
  }

  restoreMeeting(meetingData) {
    if (!meetingData || !meetingData.id) return;
    // 坏记录（显式存了空名或非文字名称、成员表不是字符串列表）在内存按安全默认值显示以免整个软件起不来，但保留原坏字段供原样落盘、不把完好单文件覆盖成默认名「会议室」或空表。
    const badTitle = Object.hasOwn(meetingData, 'title') && (typeof meetingData.title !== 'string' || !meetingData.title.trim());
    const badSubSessions = meetingData.subSessions != null && (!Array.isArray(meetingData.subSessions) || !meetingData.subSessions.every(x => typeof x === 'string'));
    if (meetingData.title != null && typeof meetingData.title !== 'string') console.warn('[meeting-restore] 群聊名称格式不对，按默认名显示：', meetingData.id);
    if (badSubSessions) console.warn('[meeting-restore] 群聊成员表格式不对，按空表显示：', meetingData.id);
    const safeTitle = badTitle ? '' : meetingData.title;
    const safeSubSessions = Array.isArray(meetingData.subSessions) ? meetingData.subSessions.filter(x => typeof x === 'string') : [];
    // 向后兼容：从旧的 researchMode/legacy meeting 字段推断 scene
    let scene = meetingData.scene;
    if (!scene) {
      if (meetingData.researchMode) {
        scene = 'research';
      } else if (safeTitle) {
        // 2026-05-05 maintainer：title 兜底推断 — 历史 bug：renderer schedulePersist 漏 scene
        //   字段写残 state.json，重启后所有 AI 群聊退化为 general（含投研，丢 ResearchAgent MCP）。
        //   schedulePersist 已修但既有 state.json 字段已丢，按 title 前缀推断兜底。
        //   匹配新前缀 "投研" / "开发" / "通用" 与历史前缀。
          if (safeTitle.includes('开发')) scene = 'dev';
        else scene = 'general';
      } else {
        scene = 'general';
      }
    } else if (scene === 'general' && !Object.hasOwn(meetingData, 'sceneHint') && safeTitle) {
      // 新通用群用 sceneHint 空值表示自动话题，名称中的「投研/开发」不再触发旧数据修复。
      // 2026-05-05 maintainer：scene-title 不一致检测 — 上次 fix（line 上方）的 title 兜底
      //   只在 scene 字段缺失时生效，但用户既存 state.json 里 scene 已被旧版错写为 'general'，
      //   兜底救不到。补一道：scene='general' 但 title 含 '投研'/'开发' 视为旧版数据迁移
      //   遗留的不一致 → 强制按 title 修正。新建 AI 群聊不会触发（title 由 createMeeting 按
      //   scene 一致生成）；用户极罕见地把通用群聊起名"投研笔记"会被误判，但权衡正确率优先。
      if (safeTitle.includes('开发')) scene = 'dev';
    }
    // 标记 mutate 入参，让调用方（main.js boot 时 stateStore.save(bootMeetings)）写盘的
    //   meetings 数组也带上修正后的 scene —— 否则 boot 时 save 用原始 bootMeetings 会把
    //   修正前的 'general' 写回 state.json，下次重启又重复迁移、永不收敛。
    meetingData.scene = scene;
    meetingData.slotSpecs = ensureStableSlotSpecs(meetingData.slotSpecs, safeSubSessions);
    const restoredTitle = safeTitle || '会议室';
    const restoredUserRenamed = !!meetingData.userRenamed;
    const restoredAutoTitleGenerated = !!meetingData.autoTitleGenerated;
    const restoredAutoTitlePending = meetingData.autoTitlePending !== undefined
      ? !!meetingData.autoTitlePending
      : (!restoredUserRenamed && !restoredAutoTitleGenerated && /^(?:通用|投研|开发|AI 群聊) #\d+$/.test(restoredTitle));
    this.meetings.set(meetingData.id, {
      id: meetingData.id,
      type: 'meeting',
      title: restoredTitle,
      ...(badTitle ? { _rawCorruptTitle: meetingData.title ?? null } : {}),
      titleRevision: Number(meetingData.titleRevision) || 0,
      workspace: typeof meetingData.workspace === 'string' ? meetingData.workspace : null,
      workspaceLabel: typeof meetingData.workspaceLabel === 'string' ? meetingData.workspaceLabel : null,
      userRenamed: restoredUserRenamed,
      autoTitlePending: restoredAutoTitlePending,
      autoTitleGenerated: restoredAutoTitleGenerated,
      subSessions: safeSubSessions,
      ...(badSubSessions ? { _rawCorruptSubSessions: meetingData.subSessions } : {}),
      layout: meetingData.layout || 'focus',
      focusedSub: meetingData.focusedSub || null,
      syncContext: !!meetingData.syncContext,
      sendTarget: meetingData.sendTarget || 'all',
      createdAt: meetingData.createdAt || Date.now(),
      lastMessageTime: meetingData.lastMessageTime || Date.now(),
      lastCompletedAt: typeof meetingData.lastCompletedAt === 'number'
        ? meetingData.lastCompletedAt
        : null,
      pinned: !!meetingData.pinned,
      bottomed: !!meetingData.bottomed && !meetingData.pinned,
      status: 'dormant',
      lastScene: meetingData.lastScene || 'free_discussion',
      scene,
      ...require('./group-scene-hint').sceneHintFields(meetingData.sceneHint),
      covenantText: meetingData.covenantText || meetingData['general' + 'Round' + 'tableCovenant'] || '',
      groupChat: true,
      groupMode: meetingData.groupMode || 'deliberation',
      groupRecentRawN: Number.isInteger(meetingData.groupRecentRawN) ? meetingData.groupRecentRawN : 5,
      completionNotificationEnabled: meetingData.completionNotificationEnabled === true,
      // meeting-create-modal（2026-05-01）：从 state.json 还原 slot 规格；
      //   老 meeting 没有此字段时为 null，渲染逻辑会按 subSessions 顺序兜底分配 slot。
      slotSpecs: meetingData.slotSpecs.slice(),
      // 2026-05-05 maintainer：BUG fix —— 旧版兜底 'pilot' 导致 free 模式 AI 群聊重启后被错误改成主驾。
      //   主驾入口已废弃，所有未识别 mode 一律 fallback 'free'。同时强制把老 meeting 的 mode='pilot'
      mode: 'free',
      // free-mode（2026-05-04）：null=首次未初始化，空数组=用户已清空（Q11=A）
      participants: Array.isArray(meetingData.participants) ? meetingData.participants : null,
      // 串行工作流配置（2026-06-17 maintainer）：重启恢复
      serialWorkflow: cloneSerialWorkflow(meetingData.serialWorkflow),
      orchestration: cloneOrchestration(meetingData.orchestration),
      answerSource: normalizeAnswerSource(meetingData.answerSource),
      memberPermissionMode: normalizeMemberPermissionMode(meetingData.memberPermissionMode),
      replyMode: normalizeReplyMode(meetingData.replyMode),
      relayOrder: normalizeRelayOrder(meetingData.relayOrder),
      _replyModeFromState: Object.prototype.hasOwnProperty.call(meetingData, 'replyMode') && meetingData.replyMode != null,
      _relayOrderFromState: Object.prototype.hasOwnProperty.call(meetingData, 'relayOrder'),
      _replyModeModified: false,
      _relayOrderModified: false,
      _timeline: [],
      _cursors: {},
      _nextIdx: 0,
      // 2026-12-03 数据丢失修复：恢复时记录还在磁盘上没读进来。这期间任何整份写回都不能带空记录，
      // 否则 {...磁盘, ...快照} 会把磁盘上的群聊对话清空（meeting-store 按这个标记决定写不写记录）。
      _timelineLoaded: false,
    });
    // 按 scene + title 末尾 #N 数字推断恢复到哪个 counter,避免新建撞号。
    // 老格式 "会议室-N" / "主驾会议 #N" 不匹配新规则,跳过。
    const restoredMode = scene;
    const seqMatch = safeTitle.match(/#(\d+)\s*$/);
    const seq = seqMatch ? parseInt(seqMatch[1], 10) : 0;
    if (restoredMode && seq > 0 && seq > this._counters[restoredMode]) {
      this._counters[restoredMode] = seq;
    }
  }

  loadTimelineLazy(meetingId) {
    const m = this.meetings.get(meetingId);
    if (!m) return false;
    // Already loaded?（旧对象没有标记时沿用原判断）
    if (m._timelineLoaded === true) return true;
    if (m._timelineLoaded === undefined && (m._timeline.length > 0 || m._nextIdx > 0)) return true;
    // 文件在但读不出时，60 秒内不再重读（追加、游标每次都会来问）。
    if (m._timelineLoadFailedAt && Date.now() - m._timelineLoadFailedAt < 60_000) return false;
    const data = meetingStore.loadMeetingFile(meetingId);
    if (!data) {
      // 文件不存在就没有可保护的记录，内存这份即为准；文件在但读不出（损坏 / 版本不认）则保持未加载，绝不覆盖它。
      if (!meetingStore.meetingFileExists?.(meetingId)) m._timelineLoaded = true;
      else m._timelineLoadFailedAt = Date.now();
      return false;
    }
    m._timelineLoaded = true;
    // state.json 里没有回答来源/协作模式（旧版本存的）时，才从群聊记录文件补回；本次启动已显式改过或 state.json 已带该字段则不覆盖。
    if (!m.answerSource && normalizeAnswerSource(data.answerSource)) m.answerSource = normalizeAnswerSource(data.answerSource);
    if (!m.memberPermissionMode && normalizeMemberPermissionMode(data.memberPermissionMode)) m.memberPermissionMode = normalizeMemberPermissionMode(data.memberPermissionMode);
    if (!m._replyModeModified && !m._replyModeFromState && normalizeReplyMode(data.replyMode) === 'relay') m.replyMode = 'relay';
    if (!m._relayOrderModified && !m._relayOrderFromState && normalizeRelayOrder(data.relayOrder)) m.relayOrder = normalizeRelayOrder(data.relayOrder);
    // 读盘失败期间新到的消息只在内存里：读到磁盘记录后接在后面（同发言人、同正文、同时刻的视为同一条），不整份替换掉（2026-12-04 审查）。
    const pending = Array.isArray(m._timeline) ? m._timeline : [];
    const pendingCursors = (m._cursors && typeof m._cursors === 'object') ? m._cursors : {};
    m._timeline = Array.isArray(data._timeline) ? data._timeline : [];
    m._cursors = (data._cursors && typeof data._cursors === 'object') ? data._cursors : {};
    m._nextIdx = typeof data._nextIdx === 'number' ? data._nextIdx : m._timeline.length;
    if (pending.length || Object.keys(pendingCursors).length) {
      const diskLength = m._timeline.length;
      for (const sid of Object.keys(pendingCursors)) if (!(sid in m._cursors)) m._cursors[sid] = diskLength;
      const seen = new Set(m._timeline.map(t => `${t.sid}\u0000${t.ts}\u0000${t.text}`));
      for (const turn of pending) {
        const key = `${turn.sid}\u0000${turn.ts}\u0000${turn.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        m._timeline.push({ ...turn, idx: m._nextIdx++ });
      }
      if (m._timeline.length > diskLength) {
        meetingStore.markDirty(meetingId, { _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: true });
      }
    }
    // 兜底回填损坏的标题与成员列表（若 per-meeting JSON 仍完好）
    if (m._rawCorruptTitle !== undefined && typeof data.title === 'string' && data.title) {
      m.title = data.title;
      delete m._rawCorruptTitle;
    }
    if (m._rawCorruptSubSessions !== undefined && Array.isArray(data.subSessions) && data.subSessions.every(x => typeof x === 'string') && data.subSessions.length) {
      m.subSessions = data.subSessions.slice();
      delete m._rawCorruptSubSessions;
    }
    // 兜底回填 slotSpecs（state.json 已写过的不覆盖）
    if (!Array.isArray(m.slotSpecs) && Array.isArray(data.slotSpecs)) {
      m.slotSpecs = data.slotSpecs.slice();
    }
    // free-mode 兜底回填（2026-05-04）：per-meeting JSON 备份 mode/participants
    if (!['pilot', 'free'].includes(m.mode) && ['pilot', 'free'].includes(data.mode)) {
      m.mode = data.mode;
    }
    if (!Array.isArray(m.participants) && Array.isArray(data.participants)) {
      m.participants = data.participants;
    }
    if (!m.serialWorkflow && data.serialWorkflow && typeof data.serialWorkflow === 'object') {
      m.serialWorkflow = cloneSerialWorkflow(data.serialWorkflow);
    }
    if (!m.orchestration && data.orchestration && typeof data.orchestration === 'object') {
      m.orchestration = cloneOrchestration(data.orchestration);
    }
    return true;
  }

  // 对话记录是否已从磁盘读进内存（改名等整份写回前用来判断能不能带上记录字段）。
  isTimelineLoaded(meetingId) {
    const m = this.meetings.get(meetingId);
    return !!m && m._timelineLoaded !== false;
  }

  // 读写对话记录前先把磁盘上的记录读进来（重启后没打开过的群聊也会收到新消息、加减成员）。
  _ensureTimeline(meetingId) {
    const m = this.meetings.get(meetingId);
    if (m && m._timelineLoaded !== true) this.loadTimelineLazy(meetingId);
    return m;
  }

  appendTurn(meetingId, sid, text, ts) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return null;
    if (typeof text !== 'string' || !text) return null;

    // Cap at 100KB to prevent OOM from runaway AI output
    const MAX = 100 * 1024;
    let safeText = text;
    if (safeText.length > MAX) {
      safeText = safeText.slice(0, MAX) + '...[truncated]';
    }

    // Dedupe: same sid+text within 2s = duplicate event from tap
    const lastTurn = m._timeline[m._timeline.length - 1];
    if (lastTurn && lastTurn.sid === sid && lastTurn.text === safeText
        && (ts - lastTurn.ts) < 2000) {
      return null;
    }

    if (m._timelineLoaded !== true && !m._timelineUnsavedWarned) {
      m._timelineUnsavedWarned = true;
      console.warn(`[meeting] ${meetingId} 的记录文件读不出，新消息只留在内存里、不写盘，以免覆盖原文件；请检查 meetings/${meetingId}.json`);
    }
    const resolvedTs = ts != null ? ts : Date.now();
    const turn = { idx: m._nextIdx++, sid, text: safeText, ts: resolvedTs };
    m._timeline.push(turn);
    m.lastMessageTime = resolvedTs;
    m.lastCompletedAt = Math.max(Number(m.lastCompletedAt) || 0, resolvedTs);
    meetingStore.markDirty(meetingId, {
      _timeline: m._timeline,
      _cursors: m._cursors,
      _nextIdx: m._nextIdx,
      _timelineLoaded: m._timelineLoaded === true,
      lastMessageTime: m.lastMessageTime,
      lastCompletedAt: m.lastCompletedAt,
    });
    return { ...turn };
  }

  getTimeline(meetingId) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return [];
    return m._timeline.map(t => ({ ...t }));
  }

  getCursor(meetingId, sid) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return null;
    if (!(sid in m._cursors)) return null;
    return m._cursors[sid];
  }

  advanceCursor(meetingId, sid, newPos) {
    const m = this._ensureTimeline(meetingId);
    if (!m) return false;
    if (!(sid in m._cursors)) return false;
    if (newPos < m._cursors[sid]) return false; // monotonic
    if (newPos > m._timeline.length) newPos = m._timeline.length;
    m._cursors[sid] = newPos;
    meetingStore.markDirty(meetingId, { _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: m._timelineLoaded === true });
    return true;
  }

  incrementalContext(meetingId, targetSid) {
    const m = this._ensureTimeline(meetingId);
    if (!m || !(targetSid in m._cursors)) {
      return { turns: [], advancedTo: 0 };
    }
    const fromIdx = m._cursors[targetSid];
    const newTurns = m._timeline
      .slice(fromIdx)
      // 'user' is a reserved literal sid; hubSessionIds are UUIDs — no collision
      // possible, so filtering on sid !== targetSid correctly excludes only the
      // target's own AI turns and never accidentally drops user turns.
      .filter(t => t.sid !== targetSid)
      .map(t => ({ ...t }));
    m._cursors[targetSid] = m._timeline.length;
    meetingStore.markDirty(meetingId, { _timeline: m._timeline, _cursors: m._cursors, _nextIdx: m._nextIdx, _timelineLoaded: m._timelineLoaded === true });
    return { turns: newTurns, advancedTo: m._cursors[targetSid] };
  }
}

function isGroupChatCapableMeeting(meeting) {
  return !!(meeting && meeting.scene);
}

function isSlotParticipatingThisTurn(meeting, slotIndex) {
  if (!meeting) return true;
  if (!Array.isArray(meeting.participants)) return true;
  return meeting.participants.includes(slotIndex);
}

module.exports = {
  MeetingRoomManager,
  ensureStableSlotSpecs,
  isGroupChatCapableMeeting,
  isSlotParticipatingThisTurn,
  MEETING_MODES,
};
