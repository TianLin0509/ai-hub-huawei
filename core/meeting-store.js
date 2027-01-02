// core/meeting-store.js
const fs = require('fs');
const path = require('path');
const { getHubDataDir } = require('./data-dir');
const { preserveTitleMetadata } = require('./title-metadata');
const { withTitleBackupWrite, withTitleBackupWriteAsync } = require('./title-backup-write');
const { isBusy, setAsideCorrupt, sleepSync } = require('./safe-read');
const { normalizeReplyMode, normalizeRelayOrder } = require('./groupchat-relay');
// 2026-05-07 多方审查 fix：见 session-store 同款注释——markDirty 检查 removed 集合
//   防 renderer 防抖窗口复活已删 meeting。
let _stateStore = null;
function _getStateStore() {
  if (_stateStore !== null) return _stateStore;
  try { _stateStore = require('./state-store'); }
  catch { _stateStore = null; }
  return _stateStore;
}
function _isMeetingRemoved(meetingId) {
  const ss = _getStateStore();
  return !!(ss && typeof ss.isMarkedRemovedMeeting === 'function' && ss.isMarkedRemovedMeeting(meetingId));
}

// 2026-05-07 maintainer — schemaVersion 1→2：补全 title/scene/createdAt/subSessions/...
//   字段，让 per-meeting JSON 成为完整权威备份。即使 state.json 损坏或被外部 Hub
//   覆盖，下次 boot 也能从 meetings/<id>.json 单独恢复整间 AI 群聊。
//   loadMeetingFile 同时支持 v1（部分字段）与 v2（完整字段），调用方按 schemaVersion
//   决定是否需要再去 state.json 取兜底。
const SCHEMA_VERSION = 2;
const DEBOUNCE_MS = 5000;

function meetingsDir() {
  return path.join(getHubDataDir(), 'meetings');
}

function ensureDir() {
  fs.mkdirSync(meetingsDir(), { recursive: true });
}

function meetingFilePath(id) {
  return path.join(meetingsDir(), `${id}.json`);
}

function _buildMeetingPayload(id, data) {
  const disk = loadMeetingFile(id);
  const rawCorruptTitle = data && '_rawCorruptTitle' in data ? data._rawCorruptTitle : (data?.title != null && typeof data.title !== 'string' ? data.title : undefined);
  const rawCorruptSubs = data && '_rawCorruptSubSessions' in data ? data._rawCorruptSubSessions : (data?.subSessions != null && !Array.isArray(data.subSessions) ? data.subSessions : undefined);
  data = keepLongerTimeline(id, preserveTitleMetadata(data, disk), disk);
  const resolvedTitle = rawCorruptTitle !== undefined
    ? (typeof disk?.title === 'string' && disk.title.trim() ? disk.title : (rawCorruptTitle ?? null))
    : (typeof data.title === 'string' ? data.title : null);
  const resolvedSubs = rawCorruptSubs !== undefined
    ? (Array.isArray(disk?.subSessions) && disk.subSessions.length ? disk.subSessions : rawCorruptSubs)
    : (Array.isArray(data.subSessions) ? data.subSessions : []);
  const now = Date.now();
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    // ── timeline + cursors（v1 已有） ──
    _timeline: Array.isArray(data._timeline) ? data._timeline : [],
    _cursors: data._cursors && typeof data._cursors === 'object' ? data._cursors : {},
    _nextIdx: typeof data._nextIdx === 'number' ? data._nextIdx : 0,
    slotSpecs: Array.isArray(data.slotSpecs) ? data.slotSpecs : null,
    mode: ['pilot', 'free'].includes(data.mode) ? data.mode : 'free',
    participants: Array.isArray(data.participants) ? data.participants : null,
    groupChat: !!data.groupChat,
    groupMode: typeof data.groupMode === 'string' ? data.groupMode : 'deliberation',
    groupRecentRawN: Number.isInteger(data.groupRecentRawN) ? data.groupRecentRawN : 5,
    workspace: typeof data.workspace === 'string' ? data.workspace : null,
    workspaceLabel: typeof data.workspaceLabel === 'string' ? data.workspaceLabel : null,
    // ── v2 新增：完整 meeting metadata（用于 boot 自我修复） ──
    title: resolvedTitle,
    titleRevision: Number(data.titleRevision) || 0,
    userRenamed: !!data.userRenamed,
    autoTitlePending: !!data.autoTitlePending,
    autoTitleGenerated: !!data.autoTitleGenerated,
    scene: typeof data.scene === 'string' ? data.scene : null,
    ...require('./group-scene-hint').sceneHintFields(data.sceneHint),
    createdAt: typeof data.createdAt === 'number' ? data.createdAt : null,
    subSessions: resolvedSubs,
    layout: typeof data.layout === 'string' ? data.layout : 'focus',
    focusedSub: typeof data.focusedSub === 'string' ? data.focusedSub : null,
    syncContext: !!data.syncContext,
    sendTarget: typeof data.sendTarget === 'string' ? data.sendTarget : 'all',
    pinned: !!data.pinned,
    bottomed: !!data.bottomed && !data.pinned,
    lastScene: typeof data.lastScene === 'string' ? data.lastScene : null,
    lastMessageTime: typeof data.lastMessageTime === 'number' ? data.lastMessageTime : null,
    lastCompletedAt: typeof data.lastCompletedAt === 'number' ? data.lastCompletedAt : null,
    covenantText: typeof data.covenantText === 'string' ? data.covenantText : '',
    immersive: !!data.immersive,
    // 串行工作流配置（2026-06-17 maintainer）：群聊可反复用，需重启恢复
    serialWorkflow: (data.serialWorkflow && typeof data.serialWorkflow === 'object') ? data.serialWorkflow : null,
    orchestration: (data.orchestration && typeof data.orchestration === 'object' && data.orchestration.enabled === true) ? data.orchestration : null,
    // 群级「回答来源」（2026-12-06）：只存 file / transcript，默认（卡片直取）存 null。
    answerSource: data.answerSource === 'file' || data.answerSource === 'transcript' ? data.answerSource : null,
    memberPermissionMode: data.memberPermissionMode === 'open' || data.memberPermissionMode === 'safe' ? data.memberPermissionMode : null,
    replyMode: normalizeReplyMode(data.replyMode),
    relayOrder: normalizeRelayOrder(data.relayOrder),
    // 时间戳
    updatedAt: typeof data.updatedAt === 'number' ? data.updatedAt : now,
    savedAt: now,
  };
}

function _tempPath(id) {
  return `${meetingFilePath(id)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
}

function saveMeetingFile(id, data) {
  if (data?.creationPending && !data.subSessions?.length) return;
  ensureDir();
  const payload = _buildMeetingPayload(id, data);
  const tmp = _tempPath(id);
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload));
    const res = withTitleBackupWrite(meetingFilePath(id), Object.hasOwn(data, 'titleRevision') ? data.titleRevision : payload.titleRevision, () => fs.renameSync(tmp, meetingFilePath(id)), { schemaVersion: SCHEMA_VERSION });
    if (!_isMeetingRemoved(id)) _getStateStore()?.clearDeletedMeeting?.(id);
    return res;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

// 本次运行里删过的群聊 → 删过几次。异步写开始后次数变了，说明写的途中群聊被删了：不再改名发布，
// 免得把刚删掉的文件写回来、下次启动又出现在左侧（2026-12-30）。不只看总表的删除标记：它在总表存好后就清了。
const _deletions = new Map();
const _deletedSince = (id, seen) => _isMeetingRemoved(id) || (_deletions.get(id) || 0) !== seen;

async function saveMeetingFileAsync(id, data) {
  const seen = _deletions.get(id) || 0;
  if (data?.creationPending && !data.subSessions?.length) return;
  await fs.promises.mkdir(meetingsDir(), { recursive: true });
  const payload = _buildMeetingPayload(id, data);
  const tmp = _tempPath(id);
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(payload));
    return await withTitleBackupWriteAsync(meetingFilePath(id), Object.hasOwn(data, 'titleRevision') ? data.titleRevision : payload.titleRevision, async () => {
      if (_deletedSince(id, seen)) return false;
      await fs.promises.rename(tmp, meetingFilePath(id));
      // 改名已经发出、群聊才被删：刚落地的这份再删掉。
      if (_deletedSince(id, seen)) { try { await fs.promises.unlink(meetingFilePath(id)); } catch { /* 已经不在 */ } return false; }
      _getStateStore()?.clearDeletedMeeting?.(id);
    }, { schemaVersion: SCHEMA_VERSION });
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

async function loadMeetingFileAsync(id) {
  try {
    return normalizeMeetingRecord(id, JSON.parse(await fs.promises.readFile(meetingFilePath(id), 'utf8')));
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[meeting-store] async load ${id} failed:`, e.message);
    return null;
  }
}

function meetingFileExists(id) {
  try { return fs.existsSync(meetingFilePath(id)); } catch { return true; }
}

function loadMeetingFile(id, { strict = false } = {}) {
  try {
    return normalizeMeetingRecord(id, JSON.parse(fs.readFileSync(meetingFilePath(id), 'utf-8')), strict);
  } catch (e) {
    if (strict && e.code !== 'ENOENT') throw e;
    if (e.code !== 'ENOENT') console.warn(`[meeting-store] load ${id} failed:`, e.message);
    return null;
  }
}

// 同步读与异步读共用同一套校验（2026-12-04 审查）：不是对象、版本不认的一律当读不出，
// 否则异步写盘会把更新版本（如 v3）的文件当底稿合并后按 v2 写回。
function normalizeMeetingRecord(id, obj, strict = false) {
  {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      if (strict) throw new SyntaxError('群聊记录不是有效对象');
      console.warn(`[meeting-store] invalid record for ${id}`);
      return null;
    }
    const v = obj.schemaVersion;
    if (v !== 1 && v !== 2) {
      if (strict) throw Object.assign(new Error('不支持的群聊记录版本：' + v), { code: 'RECORD_VERSION' });
      console.warn(`[meeting-store] schema mismatch for ${id}: ${v}`);
      return null;
    }
    // 通用兜底
    if (!['pilot', 'free'].includes(obj.mode)) obj.mode = 'free';
    obj.groupChat = !!obj.groupChat;
    if (typeof obj.groupMode !== 'string') obj.groupMode = 'deliberation';
    if (!Number.isInteger(obj.groupRecentRawN)) obj.groupRecentRawN = 5;
    if (typeof obj.workspace !== 'string') obj.workspace = null;
    if (typeof obj.workspaceLabel !== 'string') obj.workspaceLabel = null;
    if (!Array.isArray(obj.participants)) obj.participants = null;
    if (!obj.serialWorkflow || typeof obj.serialWorkflow !== 'object') obj.serialWorkflow = null;
    if (!obj.orchestration || typeof obj.orchestration !== 'object' || obj.orchestration.enabled !== true) obj.orchestration = null;
    if (obj.answerSource !== 'file' && obj.answerSource !== 'transcript') obj.answerSource = null;
    if (obj.memberPermissionMode !== 'open' && obj.memberPermissionMode !== 'safe') obj.memberPermissionMode = null;
    obj.replyMode = normalizeReplyMode(obj.replyMode);
    obj.relayOrder = normalizeRelayOrder(obj.relayOrder);
    if (typeof obj.updatedAt !== 'number') obj.updatedAt = obj.savedAt || 0;
    if (v === 1) {
      // v1 → 缺 title/scene/createdAt/subSessions 等。返回时显式带 schemaVersion=1
      // 让调用方判断是否需要补全（main.js boot 会在 state.json 里反查；如果都没有则
      // 不画 sidebar 条目，避免残缺）
      obj.schemaVersion = 1;
    }
    return obj;
  }
}

function listMeetingFiles() {
  try {
    return fs.readdirSync(meetingsDir())
      .filter(f => f.endsWith('.json') && !f.endsWith('.tmp'))
      .map(f => f.slice(0, -5));
  } catch (e) {
    // ENOENT = meetings 目录尚不存在（首次/无会议），属正常，静默返回。
    // 其它错误（权限/磁盘）会让 boot 孤儿恢复静默跳过，至少留日志以便排查。
    if (e && e.code !== 'ENOENT') console.warn('[meeting-store] listMeetingFiles 读取目录失败:', e && e.message);
    return [];
  }
}

// Boot 自我修复用：扫目录返回所有 per-meeting JSON 内容（含 schemaVersion）。
// 损坏文件 skip 不影响其他文件加载。
function listMeetingFilesWithData({ onCorrupt } = {}) {
  const out = [];
  for (const id of listMeetingFiles()) {
    try {
      const data = loadMeetingFile(id, { strict: true });
      if (data) out.push(data);
    } catch (e) {
      console.warn(`[meeting-store] load ${id} failed:`, e.message);
      if (e instanceof SyntaxError) onCorrupt?.(id);
    }
  }
  return out;
}

// 群聊文件内容坏了：坏文件改名另存（里面的对话留着人工找回），再把总表里的那份写回原处。只在启动时、群聊还没加载前用。
function repairCorruptMeetingFile(id, good) {
  const kept = setAsideCorrupt(meetingFilePath(id));
  if (kept && good) saveMeetingFile(id, good);
  return kept;
}

function deleteMeetingFile(id) {
  _deletions.set(id, (_deletions.get(id) || 0) + 1);
  const file = meetingFilePath(id);
  for (let left = 60; ; left -= 15) {
    try { fs.unlinkSync(file); return; }
    catch (e) {
      if (e.code === 'ENOENT') return;
      if (isBusy(e) && left > 0) { sleepSync(Math.min(15, left)); continue; }
      _getStateStore()?.recordDeletedMeeting?.(id);
      console.warn(`[meeting-store] delete ${id} failed:`, e.message);
      return;
    }
  }
}

// Debounced flush registry
const _dirty = new Map();
const _timers = new Map();
const _writeChains = new Map();

function withWriteLock(id, write) {
  const previous = _writeChains.get(id) || Promise.resolve();
  const task = previous.then(write);
  const tracked = task
    .catch(error => console.warn(`[meeting-store] async flush ${id} failed:`, error.message))
    .finally(() => {
      if (_writeChains.get(id) === tracked) _writeChains.delete(id);
    });
  _writeChains.set(id, tracked);
  return task;
}
function _enqueueWrite(id, snap, { strict = false } = {}) {
  const task = withWriteLock(id, async () => {
    if (_isMeetingRemoved(id)) return;
    const diskRaw = await loadMeetingFileAsync(id);
    if (refuseUnreadable(id, diskRaw, snap)) return;
    await saveMeetingFileAsync(id, mergeForWrite(id, diskRaw || {}, snap));
    if (_dirty.get(id) === snap) _dirty.delete(id);
  });
  return strict ? task : task.catch(() => {});
}

// 2026-12-03 数据丢失修复：Hub 重启后群聊的对话记录按需加载，没加载前内存里是空数组。
// 快照明确标着「记录未加载」（_timelineLoaded === false，重启恢复后还没读盘的群聊）时不写 _timeline / _cursors / _nextIdx，
// 磁盘上的保持不动；不带标记的调用保持原行为（缩短记录另由 mergeForWrite 守卫拦下）。
const TIMELINE_KEYS = ['_timeline', '_cursors', '_nextIdx'];
function withoutUnloadedTimeline(data) {
  if (!data || data._timelineLoaded !== false) return data || {};
  if (!TIMELINE_KEYS.some(key => key in data)) return data;
  const out = { ...data };
  for (const key of TIMELINE_KEYS) delete out[key];
  return out;
}
// 最后一道守卫：要写的记录比磁盘上的短（Hub 里没有合法缩短记录的功能），一律保留磁盘上的并记日志。
function mergeForWrite(id, disk, snap) {
  const merged = { ...(disk || {}), ...(snap || {}) };
  if (snap && (snap._rawCorruptTitle !== undefined || (snap.title != null && typeof snap.title !== 'string'))) {
    merged.title = (typeof disk?.title === 'string' && disk.title.trim()) ? disk.title : (snap._rawCorruptTitle !== undefined ? snap._rawCorruptTitle : snap.title);
  }
  if (snap && (snap._rawCorruptSubSessions !== undefined || (snap.subSessions != null && !Array.isArray(snap.subSessions)))) {
    merged.subSessions = (Array.isArray(disk?.subSessions) && disk.subSessions.length) ? disk.subSessions : (snap._rawCorruptSubSessions !== undefined ? snap._rawCorruptSubSessions : snap.subSessions);
  }
  const before = Array.isArray(disk && disk._timeline) ? disk._timeline.length : 0;
  const after = Array.isArray(snap && snap._timeline) ? snap._timeline.length : null;
  if (after !== null && after < before) {
    console.warn(`[meeting-store] refused to shrink timeline of ${id}: ${before} -> ${after} (loaded=${snap && snap._timelineLoaded === true})`);
    for (const key of TIMELINE_KEYS) if (key in disk) merged[key] = disk[key];
  }
  delete merged._timelineLoaded;
  delete merged._rawCorruptTitle;
  delete merged._rawCorruptSubSessions;
  return merged;
}

// 写盘载荷的守卫（2026-12-04 审查）：任何直接 saveMeetingFile / saveMeetingFileAsync 的调用（改名事务等）
// 也不能让记录比此刻磁盘上的短；不带记录字段的载荷沿用磁盘上的记录，不写成空数组。
function keepLongerTimeline(id, data, disk) {
  const diskTimeline = Array.isArray(disk && disk._timeline) ? disk._timeline : null;
  if (!data || !diskTimeline || !diskTimeline.length) return data;
  const nextTimeline = Array.isArray(data._timeline) ? data._timeline : null;
  if (nextTimeline && nextTimeline.length >= diskTimeline.length) return data;
  if (nextTimeline) console.warn(`[meeting-store] refused to shrink timeline of ${id} on save: ${diskTimeline.length} -> ${nextTimeline.length}`);
  const out = { ...data };
  for (const key of TIMELINE_KEYS) if (key in disk) out[key] = disk[key];
  return out;
}

function diskSchemaIsNewer(id) {
  try {
    const v = JSON.parse(fs.readFileSync(meetingFilePath(id), 'utf8'))?.schemaVersion;
    return Number.isFinite(v) && v > SCHEMA_VERSION;
  } catch { return false; }
}

// 文件在但读不出（损坏 / 版本不认）而内存记录又没加载：写下去就会用空记录盖掉它，宁可这次不写（2026-12-03 审查）。
function refuseUnreadable(id, diskRaw, snap) {
  if (diskRaw || !meetingFileExists(id)) return false;
  // 磁盘上是更新版本 Hub 写的记录（schemaVersion 更高）：不论内存是否已加载，都不用旧格式覆盖它（2026-12-04 审查）。
  if (diskSchemaIsNewer(id)) {
    console.warn(`[meeting-store] ${id}.json 是更新版本写的记录，跳过本次写盘以保留原文件`);
    return true;
  }
  if (snap && snap._timelineLoaded === true) return false;
  console.warn(`[meeting-store] ${id}.json 读不出且记录未加载，跳过本次写盘以保留原文件`);
  return true;
}

function markDirty(id, data) {
  if (!id || (data?.creationPending && !data.subSessions?.length)) return;
  if (_isMeetingRemoved(id)) return;  // 防复活
  const prev = _dirty.get(id) || {};
  const next = { ...prev, ...withoutUnloadedTimeline(data) };
  // 待写快照里已有「已加载」的记录时，后来不带记录的快照（界面自动保存等，标记为 false）不能把标记改回 false，
  // 否则文件暂时读不出时整份快照被跳过、已收到的新消息丢失（2026-12-04 审查）。
  if (prev._timelineLoaded === true) next._timelineLoaded = true;
  _dirty.set(id, next);
  if (_timers.has(id)) clearTimeout(_timers.get(id));
  const t = setTimeout(() => {
    if (_isMeetingRemoved(id)) {
      _dirty.delete(id);
      _timers.delete(id);
      return;
    }
    const snap = _dirty.get(id);
    if (snap) void _enqueueWrite(id, snap);
    _timers.delete(id);
  }, DEBOUNCE_MS);
  t.unref?.();
  _timers.set(id, t);
}

// 退出落盘先等在途的异步写（最多 FLUSH_WAIT_MS）：否则同步写完最终快照后，较旧的异步写再改名发布会把它盖回去，
// 同步加标题锁时也会撞上异步写拿着的锁而空转等待（2026-12-04 审查）。
// 写失败的留在待写队列里（退出被取消后还能再写）；strict 时全部试完再报错，让退出收尾知道没存上（2026-12-30）。
const FLUSH_WAIT_MS = 3000;
async function flushAll({ strict = false } = {}) {
  const failed = [];
  for (const [, t] of _timers) clearTimeout(t);
  _timers.clear();
  if (_writeChains.size) {
    let timer;
    await Promise.race([
      Promise.allSettled([..._writeChains.values()]),
      new Promise(resolve => { timer = setTimeout(resolve, FLUSH_WAIT_MS); }),
    ]).finally(() => clearTimeout(timer));
  }
  for (const [id, snap] of [..._dirty]) {
    try {
      if (!_isMeetingRemoved(id)) {
        const diskRaw = loadMeetingFile(id);
        if (!refuseUnreadable(id, diskRaw, snap)) saveMeetingFile(id, mergeForWrite(id, diskRaw || {}, snap));
        else if (temporarilyUnreadable(id)) throw new Error('群聊文件暂时读不到');
      }
      if (_dirty.get(id) === snap) _dirty.delete(id);
    } catch (e) { failed.push(e); console.warn(`[meeting-store] flushAll ${id} failed:`, e.message); }
  }
  if (strict && failed.length) throw new Error(`${failed.length} 个群聊没能保存：${failed[0].message}`);
}
function temporarilyUnreadable(id) {
  try { fs.readFileSync(meetingFilePath(id)); return false; } catch (e) { return isBusy(e); }
}

// 删群聊前先等它的在途写入落定，再把防抖里的最新内容写盘（同 session-store.flushDirty）。
async function flushDirty(id) {
  while (_writeChains.has(id)) await _writeChains.get(id);
  if (!_dirty.has(id) || _isMeetingRemoved(id)) return false;
  if (_timers.has(id)) { clearTimeout(_timers.get(id)); _timers.delete(id); }
  await _enqueueWrite(id, _dirty.get(id), { strict: true });
  return true;
}

async function flushPending() {
  for (const timer of _timers.values()) clearTimeout(timer);
  _timers.clear();
  await Promise.all([..._dirty].map(([id, snap]) => _enqueueWrite(id, snap, { strict: true })));
}

function cancelDirty(id) {
  if (_timers.has(id)) {
    clearTimeout(_timers.get(id));
    _timers.delete(id);
  }
  _dirty.delete(id);
}

module.exports = {
  saveMeetingFile,
  loadMeetingFile,
  listMeetingFiles,
  listMeetingFilesWithData,
  deleteMeetingFile,
  markDirty,
  meetingFileExists,
  repairCorruptMeetingFile,
  flushDirty,
  mergeForWrite,
  _mergeForWrite: mergeForWrite,
  cancelDirty,
  flushAll,
  flushPending,
  withWriteLock,
  SCHEMA_VERSION,
  DEBOUNCE_MS,
};
