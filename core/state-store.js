const fs = require('fs');
const path = require('path');
const { getHubDataDir } = require('./data-dir');
const { renameSync, rename } = require('./fs-rename-retry');
const { acquireLock, acquireLockAsync, releaseLock, releaseLockAsync } = require('./file-lock');
const { migrateLegacyBranchSessionMeta } = require('./session-title-guards');
const { healPersistedBranchSessionTitles } = require('./branch-session-titles');
const { preserveTitleMetadata, titleRevision } = require('./title-metadata');
const { isBackgroundPurpose } = require('./session-background-purpose');

const STATE_DIR = getHubDataDir();
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const LOCK_FILE = STATE_FILE + '.lock';
const CURRENT_VERSION = 1;

// 2026-05-07 maintainer — 多 Hub 并发安全：
//   - 旧版 save() 是 last-writer-wins 全量覆盖，多 Hub 共享同一份 ~/.ai-hub-community
//     时会互相吞 session/AI 群聊；这版改为 acquireLock + read-merge-write。
//   - 每条 session/meeting 加 updatedAt（毫秒），merge 时 LWW 仲裁。
//   - 删除靠显式 _removedSessionIds/_removedMeetingIds set（main.js 持续 push），
//     不依赖"内存里没有 = 已删除"，避免某 Hub 启动时把别 Hub 的进展抹掉。
//   - 锁拿不到时拒绝无锁直写；Windows 原子替换的瞬时 EPERM 则在持锁期内有界重试。

const _removedSessionIds = new Set();
const { preserveLatestInteraction } = require('./session-recency');
const _removedMeetingIds = new Set();

function markRemovedSession(hubId) { if (hubId) _removedSessionIds.add(hubId); }
function markRemovedMeeting(meetingId) { if (meetingId) _removedMeetingIds.add(meetingId); }
// 2026-05-07 多方审查 fix：暴露 isMarked* 给 session-store/meeting-store 的 markDirty
//   做防御。renderer schedulePersist 是 400ms 防抖的，close-meeting 同步标记 removed
//   后，紧随其后的 persist-sessions IPC 可能仍带着已删 hubId（renderer 的 sessions
//   Map 还没收到 session-closed 事件就 send 了），main.js 会调 markDirty(sid, ...)，
//   把刚删的 per-session JSON 又写回来。markDirty 检查这个集合，跳过即可。
//   注意：成功写入后清理 set，所以这道防御只在 save 周期内有效；正常 save 完成后，
//   下一轮 persist-sessions 已经 diff 出 sid → 走 removed 路径，文件再次被删。
// 「最近删除」恢复了群聊（负责人 #1099 P0-2）：撤掉还没写进总表的删除标记。
function unmarkRemoved(id) { _removedSessionIds.delete(id); _removedMeetingIds.delete(id); }
function isMarkedRemovedSession(hubId) { return _removedSessionIds.has(hubId); }
function isMarkedRemovedMeeting(meetingId) { return _removedMeetingIds.has(meetingId); }
function _snapshotRemoved() {
  return { sessions: [..._removedSessionIds], meetings: [..._removedMeetingIds] };
}
function _commitRemoved(removed) {
  for (const id of removed.sessions) _removedSessionIds.delete(id);
  for (const id of removed.meetings) _removedMeetingIds.delete(id);
}

function defaultState() {
  return {
    version: CURRENT_VERSION,
    cleanShutdown: true,
    sessions: [],
    meetings: [],
    immersiveByMeeting: {},
  };
}

// Confirmed user edits must never turn a failed read into an empty snapshot.
function _readDiskStateStrict() {
  let contents;
  try { contents = fs.readFileSync(STATE_FILE, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return defaultState(); throw error; }
  const parsed = JSON.parse(contents);
  if (parsed.version !== CURRENT_VERSION || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.meetings)) throw new Error('state.json 版本或结构无效，名称未保存');
  return _normalizeState(parsed);
}

// state.json 读坏（截断、乱码、结构不对）或丢了：不再静默当成空状态（负责人 #1075）。
//   写入前保留上一份读得通的 state.json.bak（最多每 BACKUP_MIN_INTERVAL_MS 一份，总表可能有几 MB）；
//   读坏时把坏文件另存 state.json.corrupt-<时刻>，改读 .bak，并记下这次回退（lastLoadRecovery），启动后界面明确提示用户。
const BACKUP_FILE = STATE_FILE + '.bak';
const BACKUP_MIN_INTERVAL_MS = 10 * 60 * 1000;
let _lastBackupAt = 0;
let _diskHealthy = false;   // 最近一次读到 / 写出的 state.json 是读得通的：只有这样才拿它做 .bak
let _loadRecovery = null;
function _parseValid(raw) {
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.meetings)) throw new Error('state.json 结构无效');
  return parsed;
}
// forSave：运行中保存时读到坏的 / 丢了的 state.json。坏文件照样另存，但不拿 .bak 合并——.bak 最多 10 分钟前，
// 里面还有这之后删掉的会话和群聊（删除标记每次保存后就清了），合进来会把它们复活；以内存里这份为准写盘（负责人 #1099 P1-2）。
function _recoverFromBackup(error, { forSave = false } = {}) {
  const missing = error && error.code === 'ENOENT';
  let corruptCopy = '';
  if (!missing) {
    corruptCopy = `${STATE_FILE}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(STATE_FILE, corruptCopy); } catch { corruptCopy = ''; }
  }
  if (forSave) {
    _diskHealthy = false;
    if (!missing) console.warn('[hub] 保存时 state.json 读不通，坏文件已另存，按内存里的状态重写：', String(error && error.message || error).slice(0, 120));
    return defaultState();
  }
  let backup = null, backupAt = 0;
  try {
    backup = _parseValid(fs.readFileSync(BACKUP_FILE, 'utf8'));
    backupAt = fs.statSync(BACKUP_FILE).mtimeMs;
    if (backup.version !== CURRENT_VERSION) backup = null;
  } catch { backup = null; }
  if (missing && !backup) return defaultState();   // 全新安装：两份都没有，就是空的
  _loadRecovery = { at: Date.now(), reason: missing ? 'state.json 不见了' : `state.json 读不通（${String(error && error.message || error).slice(0, 120)}）`,
    restored: !!backup, backupAt, corruptCopy };
  _diskHealthy = false;
  console.warn('[hub] state.json 读取失败，' + (backup ? '已改用 state.json.bak' : '也没有可用的 state.json.bak') + '：', _loadRecovery.reason);
  return backup ? _normalizeState(backup) : defaultState();
}

function _readDiskState(opts = {}) {
  let raw;
  try { raw = fs.readFileSync(STATE_FILE, 'utf-8'); }
  catch (error) { return _recoverFromBackup(error, opts); }
  let parsed;
  try { parsed = _parseValid(raw); }
  catch (error) { return _recoverFromBackup(error, opts); }
  if (parsed.version !== CURRENT_VERSION) {
    try { fs.copyFileSync(STATE_FILE, STATE_FILE + '.old'); } catch {}
    return defaultState();
  }
  _diskHealthy = true;
  return _normalizeState(parsed);
}

async function _readDiskStateAsync(opts = {}) {
  let raw;
  try { raw = await fs.promises.readFile(STATE_FILE, 'utf8'); }
  catch (error) { return _recoverFromBackup(error, opts); }
  let parsed;
  try { parsed = _parseValid(raw); }
  catch (error) { return _recoverFromBackup(error, opts); }
  if (parsed.version !== CURRENT_VERSION) {
    try { await fs.promises.copyFile(STATE_FILE, STATE_FILE + '.old'); } catch {}
    return defaultState();
  }
  _diskHealthy = true;
  return _normalizeState(parsed);
}

// 覆盖 state.json 之前：上一份是读得通的，就留一份 .bak（限频）。
// 空的 state.json（一条会话、一个群聊都没有）不覆盖有内容的 .bak（负责人 #1099 P1-3）；先写 .bak.tmp 再改名，不留半截 .bak。
function _entryCount(raw) { try { const p = _parseValid(raw); return p.sessions.length + p.meetings.length; } catch { return -1; } }
// diskCount：调用方刚读到的盘上那份有几条（会话 + 群聊），给了就不再读、解析 state.json（异步保存路径，负责人 #1109 P2-1）。
// 跳过（空的不覆盖有内容的 .bak）也算一次，10 分钟内不再反复检查。
function _keepEmptyOverBak(count) {
  if (count !== 0) return false;
  let old = '';
  try { old = fs.readFileSync(BACKUP_FILE, 'utf8'); } catch { /* 没有旧 .bak */ }
  return _entryCount(old) > 0;
}
function _backupBeforeWrite(diskCount) {
  if (!_diskHealthy || Date.now() - _lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
  const tmp = BACKUP_FILE + '.tmp';
  try {
    const raw = typeof diskCount === 'number' ? null : fs.readFileSync(STATE_FILE, 'utf8');
    const count = typeof diskCount === 'number' ? diskCount : _entryCount(raw);
    if (count < 0) return;
    if (_keepEmptyOverBak(count)) { _lastBackupAt = Date.now(); return; }
    if (raw === null) fs.copyFileSync(STATE_FILE, tmp); else fs.writeFileSync(tmp, raw);
    renameSync(tmp, BACKUP_FILE);
    _lastBackupAt = Date.now();
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 下次再写 */ }
    if (error.code !== 'ENOENT') console.warn('[hub] state.json.bak 没写成：', error.message);
  }
}
async function _backupBeforeWriteAsync(diskCount) {
  if (!_diskHealthy || Date.now() - _lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
  const tmp = BACKUP_FILE + '.tmp';
  try {
    if (_keepEmptyOverBak(diskCount)) { _lastBackupAt = Date.now(); return; }
    await fs.promises.copyFile(STATE_FILE, tmp);
    await rename(tmp, BACKUP_FILE);
    _lastBackupAt = Date.now();
  } catch (error) {
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* 下次再写 */ }
    if (error.code !== 'ENOENT') console.warn('[hub] state.json.bak 没写成：', error.message);
  }
}
const _stateCount = s => (Array.isArray(s?.sessions) ? s.sessions.length : 0) + (Array.isArray(s?.meetings) ? s.meetings.length : 0);
function lastLoadRecovery() { return _loadRecovery; }
function _resetBackupForTest() { _lastBackupAt = 0; _diskHealthy = false; _loadRecovery = null; _diskCache = null; }

function _normalizeState(parsed) {
  if (!Array.isArray(parsed.sessions)) parsed.sessions = [];
  parsed.sessions = parsed.sessions.map((session) => {
    const s = migrateLegacyBranchSessionMeta(session);
    if (!s || typeof s !== 'object') return s;
    if (s.codexSid === undefined) s.codexSid = null;
    if (s.codexProfile === undefined) s.codexProfile = null;
    if (s.codexProfileLabel === undefined) s.codexProfileLabel = null;
    if (s.geminiChatId === undefined) s.geminiChatId = null;
    if (s.geminiProjectHash === undefined) s.geminiProjectHash = null;
    if (s.geminiProjectRoot === undefined) s.geminiProjectRoot = null;
    if (s.kimiSid === undefined) s.kimiSid = null;
    if (s.kimiSessionDir === undefined) s.kimiSessionDir = null;
    if (typeof s.updatedAt !== 'number') s.updatedAt = 0;  // 老条目视为最古老
    return s;
  });
  if (!Array.isArray(parsed.meetings)) parsed.meetings = [];
  for (const m of parsed.meetings) {
    if (typeof m.updatedAt !== 'number') m.updatedAt = 0;
  }
  if (!parsed.immersiveByMeeting || typeof parsed.immersiveByMeeting !== 'object') parsed.immersiveByMeeting = {};
  return parsed;
}

function load() {
  return _readDiskState();
}

// loadAndSelfHeal — boot path
//   1. read state.json
//   2. scan sessions/<id>.json  → restore orphans missing from state.sessions
//   3. scan meetings/<id>.json  → restore orphans missing from state.meetings (v2 only)
//   4. write back the healed state (cleanShutdown=false, sync)
//   返回 healed state.
function loadAndSelfHeal({ sessionStore, meetingStore, canEditSession = () => true } = {}) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const fd = acquireLock(LOCK_FILE, { retries: 300, retryDelayMs: 10 });
  // 2026-05-07 多方审查 fix：原版即使 fd==null 仍 read+merge+write，
  //   两 Hub 同时 boot 时第二个会盖掉第一个还没完成的写。
  // 改为：拿不到锁时只读不写，返回当前盘上 state（仍执行 self-heal 合并扫描，
  //   但不写回磁盘）。下次正常 save 路径会自然把内存合并落盘。
  const haveLock = fd != null;
  try {
    const disk = _readDiskState();
    // 2026-05-07 maintainer：保留盘上原始 cleanShutdown，让 main.js 看到 reboot 是不是
    //   优雅退出。下方 disk.cleanShutdown=false 会立即翻 flag，不能影响这个值。
    const originalCleanShutdown = !!disk.cleanShutdown;

    // session orphans — listSessionFilesWithData 内部已 try/catch（损坏 JSON skip）；
    //   再外层裹一道防御，万一目录权限错也不让 boot 死掉。
    if (sessionStore && typeof sessionStore.listSessionFilesWithData === 'function') {
      try {
        const onDisk = new Set(disk.sessions.map(s => s.hubId));
        const fromFiles = sessionStore.listSessionFilesWithData();
        for (const data of fromFiles) {
          if (!data || !data.hubId) continue;
          if (onDisk.has(data.hubId)) {
            const i = disk.sessions.findIndex(s => s.hubId === data.hubId);
            if (i >= 0) {
              const prior = disk.sessions[i];
              const winner = (data.updatedAt || 0) > (prior.updatedAt || 0) ? { ...prior, ...data } : prior;
              disk.sessions[i] = preserveTitleMetadata(preserveLatestInteraction(winner, prior, data), winner === prior ? data : prior);
            }
          } else {
            disk.sessions.push({ ...data });
          }
        }
      } catch (e) {
        console.warn('[hub] session-store self-heal scan failed:', e.message);
      }
    }

    let meetingBackups = [];
    // meeting orphans
    if (meetingStore && typeof meetingStore.listMeetingFilesWithData === 'function') {
      try {
        const onDisk = new Set(disk.meetings.map(m => m.id));
        const fromFiles = meetingStore.listMeetingFilesWithData();
        meetingBackups = fromFiles;
        for (const data of fromFiles) {
          if (!data || !data.id) continue;
          if (onDisk.has(data.id)) {
            const i = disk.meetings.findIndex(m => m.id === data.id);
            if (i >= 0 && (data.updatedAt || 0) > (disk.meetings[i].updatedAt || 0)) {
              // v2 文件版字段更全（含 title/scene/createdAt/...），覆盖式合并
              disk.meetings[i] = preserveTitleMetadata({ ...disk.meetings[i], ...data }, disk.meetings[i]);
            } else if (i >= 0) {
              disk.meetings[i] = preserveTitleMetadata(disk.meetings[i], data);
            }
          } else if ((data.schemaVersion || 0) >= 2) {
            // v2 文件包含完整字段，可单独还原
            disk.meetings.push({ ...data });
          }
          // v1 only 文件无 state.json 条目 → 字段不全，跳过避免画残缺侧边栏
        }
      } catch (e) {
        console.warn('[hub] meeting-store self-heal scan failed:', e.message);
      }
    }

    // Older builds deleted group members on unexpected CLI exit. An intact
    // roster backup plus exact native identities can restore the empty room.
    if (haveLock && sessionStore && meetingStore) {
      const repairs = require('./meeting-member-recovery').recoverEmptyMeetingMembers(disk, meetingBackups, { canEditSession });
      for (const repair of repairs) {
        for (const member of repair.members) sessionStore.saveSessionFile(member.hubId, member);
      }
    }

    // Old fork handlers persisted only "Codex 2 · 分支" and did not retain the
    // Hub parent id. Codex's own session_meta still carries forked_from_id, so
    // recover the parent and use its real title (or the owning meeting title)
    // before state.json and per-session JSON are written back.
    const healedBranches = healPersistedBranchSessionTitles(disk, {
      canEditSession,
      sessionStore: haveLock ? sessionStore : null,
      logger: console,
    });
    if (healedBranches.length > 0) {
      console.log(`[branch-title] healed ${healedBranches.length} persisted branch title(s)`);
    }

    // Persist the legacy backend identity once. A manual [Team] title or an
    // explicit visibility choice is never interpreted as a backend marker.
    if (haveLock && sessionStore?.loadSessionFile && sessionStore?.saveSessionFile) {
      for (const session of disk.sessions) {
        if (!session?.hiddenFromSidebar || session.userRenamed || isBackgroundPurpose(session.purpose) || !/^\[Team\]/.test(session.title || '') || !canEditSession(session)) continue;
        try {
          const backup = sessionStore.loadSessionFile(session.hubId, { raw: true, strict: true });
          if (!backup || !Object.hasOwn(backup, 'hiddenFromSidebar')) sessionStore.saveSessionFile(session.hubId, session);
        } catch (error) {
          console.warn('[hub] legacy background metadata migration failed:', error.message);
          disk.storageWriteError = { code: error.code || '', message: error.message };
        }
      }
    }

    disk.cleanShutdown = false;
    if (haveLock) {
      // 只在拿到锁的情况下写盘，避免与并发 boot 的 Hub 互踩
      // 写失败（磁盘满、目录只读）不致命：用内存状态继续启动，并把原因带给调用方。
      try { _writeMergedToDisk(disk); }
      catch (error) {
        console.warn('[hub] loadAndSelfHeal: state.json 写入失败，用内存状态继续：', error && error.code || '', error && error.message);
        disk.storageWriteError = { code: error && error.code || '', message: String(error && error.message || error) };
      }
    } else {
      console.warn('[hub] loadAndSelfHeal: lock unavailable, returning in-memory heal without disk write');
    }
    // 返回时 cleanShutdown 字段已被翻成 false（运行中状态），但我们额外暴露
    //   bootWasCleanShutdown 给调用方判断"上次是不是优雅退出"。
    disk.bootWasCleanShutdown = originalCleanShutdown;
    return disk;
  } finally {
    if (fd != null) releaseLock(fd, LOCK_FILE);
  }
}

function mergeState(diskState, memState, removed = { sessions: [], meetings: [] }) {
  const sessByHubId = new Map();
  for (const raw of diskState.sessions || []) {
    const s = migrateLegacyBranchSessionMeta(raw);
    if (s && s.hubId) sessByHubId.set(s.hubId, s);
  }
  for (const raw of memState.sessions || []) {
    const s = migrateLegacyBranchSessionMeta(raw);
    if (!s || !s.hubId) continue;
    const existing = sessByHubId.get(s.hubId);
    const winner = !existing || (s.updatedAt || 0) >= (existing.updatedAt || 0) ? s : existing;
    sessByHubId.set(s.hubId, preserveTitleMetadata(preserveLatestInteraction(winner, existing, s), winner === s ? existing : s));
  }
  for (const id of removed.sessions || []) sessByHubId.delete(id);

  const meetByMtgId = new Map();
  for (const m of diskState.meetings || []) if (!(m.creationPending && !m.subSessions?.length)) meetByMtgId.set(m.id, m);
  for (const m of memState.meetings || []) {
    if (!m || !m.id || (m.creationPending && !m.subSessions?.length)) continue;
    const existing = meetByMtgId.get(m.id);
    if (!existing || (m.updatedAt || 0) >= (existing.updatedAt || 0)) {
      meetByMtgId.set(m.id, preserveTitleMetadata(m, existing));
    } else {
      meetByMtgId.set(m.id, preserveTitleMetadata(existing, m));
    }
  }
  for (const id of removed.meetings || []) meetByMtgId.delete(id);

  return {
    version: CURRENT_VERSION,
    cleanShutdown: !!memState.cleanShutdown,
    sessions: [...sessByHubId.values()],
    meetings: [...meetByMtgId.values()],
    immersiveByMeeting: { ...(diskState.immersiveByMeeting || {}), ...(memState.immersiveByMeeting || {}) },
  };
}

// state.json carries every session the Hub has ever kept (1400+ in real use,
// ~5 MB indented) and is rewritten every couple of seconds while agents run.
// Indentation doubled the stringify cost on Main's thread (52 ms -> 17 ms
// compact on real data) and nothing reads the file by eye.
function _serializeState(state) {
  return JSON.stringify(state);
}

// What this process last wrote, keyed by the file identity it produced. While
// no other Hub has replaced the file since, the next save merges against this
// instead of reading and parsing the whole file again on Main's thread.
let _diskCache = null;

async function _statDiskAsync() {
  try {
    const stat = await fs.promises.stat(STATE_FILE);
    return { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch {
    return null;
  }
}

function _sameDiskIdentity(left, right) {
  return !!left && !!right
    && left.mtimeMs === right.mtimeMs && left.size === right.size && left.ino === right.ino;
}

function _writeMergedToDisk(state, diskCount) {
  _diskCache = null;
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fs.writeFileSync(tmp, _serializeState(state));
    _backupBeforeWrite(diskCount);
    renameSync(tmp, STATE_FILE);
    _diskHealthy = true;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
  }
}

async function _writeMergedToDiskAsync(state, diskCount) {
  await fs.promises.mkdir(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await fs.promises.writeFile(tmp, _serializeState(state));
    await _backupBeforeWriteAsync(diskCount);
    await rename(tmp, STATE_FILE);
    _diskHealthy = true;
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

function _stampUpdatedAt(state) {
  const now = Date.now();
  if (Array.isArray(state.sessions)) {
    for (const s of state.sessions) if (typeof s.updatedAt !== 'number') s.updatedAt = now;
  }
  if (Array.isArray(state.meetings)) {
    for (const m of state.meetings) if (typeof m.updatedAt !== 'number') m.updatedAt = now;
  }
}

// 运行期只对连续失败告警。新快照取代旧重试，避免恢复后写回过期状态。
const saveListeners = new Set();
let stall = null, retryTimer = null, saveGeneration = 0;
function onSaveHealth(fn) {
  saveListeners.add(fn);
  return () => saveListeners.delete(fn);
}
function emitHealth(stalled) {
  for (const fn of saveListeners) { try { fn({ stalled }); } catch {} }
}
function supersedeRetry() {
  saveGeneration++;
  clearTimeout(retryTimer);
  retryTimer = null;
}
function saveOk(removed) {
  _commitRemoved(removed);
  const reported = stall?.reported;
  stall = null;
  if (reported) emitHealth(false);
}
function saveFailed(state, generation) {
  stall ||= { since: Date.now(), reported: false };
  if (!stall.reported && Date.now() - stall.since >= 120000) {
    stall.reported = true;
    emitHealth(true);
  }
  if (!retryTimer && state && generation === saveGeneration) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (generation === saveGeneration && !_pendingState) _enqueueSave(state, true);
    }, 30000);
    retryTimer.unref?.();
  }
}

function _saveImpl(state) {
  _stampUpdatedAt(state);

  // Reserved for boot/final shutdown and tests. It may wait longer than a
  // normal async save, but it must never write without mutual exclusion.
  const fd = acquireLock(LOCK_FILE, { retries: 1200, retryDelayMs: 10 });
  if (fd == null) {
    saveFailed(null, saveGeneration);
    console.warn('[hub] state save skipped: lock unavailable; refusing unsafe no-lock write');
    return;
  }

  try {
    const disk = _readDiskState({ forSave: true });
    const removed = _snapshotRemoved();
    const diskCount = _stateCount(disk);
    const merged = mergeState(disk, state, removed);
    _writeMergedToDisk(merged, diskCount);
    saveOk(removed);
  } catch (e) {
    saveFailed(null, saveGeneration);
    console.warn('[hub] state save failed:', e.message);
  } finally {
    releaseLock(fd, LOCK_FILE);
  }
}

async function _saveImplAsync(state, { strict = false, generation = saveGeneration, retry = false } = {}) {
  if (!state) return;
  _stampUpdatedAt(state);
  const handle = await acquireLockAsync(LOCK_FILE, { retries: 1200, retryDelayMs: 10 });
  if (!handle) {
    if (strict) throw new Error('state.json 保存锁不可用');
    saveFailed(state, generation);
    console.warn('[hub] async state save skipped: lock unavailable; refusing unsafe no-lock write');
    return;
  }
  try {
    if (retry && generation !== saveGeneration) return;
    const cached = _diskCache;
    _diskCache = null;
    const disk = cached && _sameDiskIdentity(cached.identity, await _statDiskAsync())
      ? cached.state
      : await _readDiskStateAsync({ forSave: true });
    const diskCount = _stateCount(disk);
    const removed = _snapshotRemoved();
    const merged = mergeState(disk, state, removed);
    if (retry && generation !== saveGeneration) return;
    await _writeMergedToDiskAsync(merged, diskCount);
    saveOk(removed);
    // Still under the lock, so this identity is the file we just renamed in.
    const identity = await _statDiskAsync();
    if (identity) _diskCache = { identity, state: merged };
  } catch (error) {
    if (strict) throw error;
    saveFailed(state, generation);
    console.warn('[hub] async state save failed:', error.message);
  } finally {
    await releaseLockAsync(handle, LOCK_FILE);
  }
}

// A save lands SAVE_DELAY_MS after the first change of a burst, then at most
// once per SAVE_MIN_INTERVAL_MS. Running agents change session metadata every
// second or so; a plain debounce either never fired under that stream or, at
// 500 ms, rewrote the whole file on nearly every change. Each timer always
// writes the newest pending state, and flushPending() bypasses the wait.
const SAVE_DELAY_MS = 500;
// 200 ms 内已落每会话文件（core/session-store.js），启动时按 updatedAt 合回总表，所以放宽到 15 秒一写不丢数据；退出时 flushPending 照旧立即写。
const SAVE_MIN_INTERVAL_MS = 15000;
// 低开销模式（2026-11-23 P1 L6）运行期把最短间隔再放宽（见 core/low-overhead-policy.js）；关掉恢复默认。退出前 flushPending 照常立刻刷盘。
let saveMinIntervalMs = SAVE_MIN_INTERVAL_MS;
// 已挂着的保存按新间隔重排（Codex 非阻断 / Gemini 建议）：从长间隔切回短间隔时（当时是 5→2 秒，2026-11-28 起默认 30→15 秒），当次待存的状态不多等。
// 只提前、不推后：新间隔更长时已挂的那次照旧按原时刻落盘。
let saveDebounceDueAt = 0;
function setSaveMinInterval(ms) {
  const n = Number(ms);
  saveMinIntervalMs = Number.isFinite(n) && n >= SAVE_DELAY_MS ? n : SAVE_MIN_INTERVAL_MS;
  if (saveDebounceTimer && _pendingState) {
    const dueAt = Math.max(Date.now(), _lastSaveStartedAt + saveMinIntervalMs);
    if (dueAt < saveDebounceDueAt) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
      _armSave(dueAt - Date.now());
    }
  }
  return saveMinIntervalMs;
}
let saveDebounceTimer = null;
let _lastSaveStartedAt = 0;
let _pendingState = null;
let _saveQueue = Promise.resolve();

function _enqueueSave(state, retry = false) {
  const generation = saveGeneration;
  _saveQueue = _saveQueue
    .then(() => retry && generation !== saveGeneration ? undefined : _saveImplAsync(state, { generation, retry }))
    .catch((error) => console.warn('[hub] async state save queue failed:', error.message));
  return _saveQueue;
}

function save(state, { sync = false } = {}) {
  supersedeRetry();
  _pendingState = state;
  if (sync) {
    if (saveDebounceTimer) { clearTimeout(saveDebounceTimer); saveDebounceTimer = null; }
    _saveImpl(_pendingState);
    _pendingState = null;
    return;
  }
  if (saveDebounceTimer) return;
  _armSave(Math.max(SAVE_DELAY_MS, _lastSaveStartedAt + saveMinIntervalMs - Date.now()));
}

function _armSave(delay) {
  saveDebounceDueAt = Date.now() + Math.max(0, delay);
  saveDebounceTimer = setTimeout(() => {
    const s = _pendingState;
    _pendingState = null;
    saveDebounceTimer = null;
    saveDebounceDueAt = 0;
    _lastSaveStartedAt = Date.now();
    _enqueueSave(s);
  }, Math.max(0, delay));
}

function flushPending() {
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
    const state = _pendingState;
    _pendingState = null;
    if (state) _enqueueSave(state);
  }
  return _saveQueue;
}

// 显式保存也进入同一个串行队列。在等待队列之前撤销旧重试，失败原样交给调用方。
function saveForRestart(state) {
  const previous = flushPending(); // 旧快照先带原代次入队，失败时不可再登记重试。
  supersedeRetry();
  const task = previous.then(() => _saveImplAsync(state, { strict: true }));
  _saveQueue = task.catch(() => {});
  return task;
}

// A single main-process transaction owns name changes. Hold the state lock
// through both atomic replacements; if the backup fails, restore the state
// snapshot before returning failure. Normal queued saves use titleRevision to
// retain a newer committed name even if their metadata snapshot was older.
function commitTitle({ type, id, base, getBase = () => base, title, writeBackup, guard = run => run() }) {
  const task = _saveQueue.then(async () => {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const handle = await acquireLockAsync(LOCK_FILE, { retries: 1200, retryDelayMs: 10 });
    if (!handle) throw new Error('名称保存锁不可用，请重试');
    try {
      const before = _readDiskStateStrict(), key = type === 'session' ? 'sessions' : 'meetings';
      const latest = getBase();
      if (!latest) throw new Error('会话已关闭或移除，请刷新后重试');
      const identity = type === 'session' ? 'hubId' : 'id';
      const prior = before[key].find(record => record[identity] === id);
      const record = { ...prior, ...latest, [identity]: id, title,
        titleRevision: Math.max(titleRevision(prior), titleRevision(latest)) + 1,
        userRenamed: true, autoTitlePending: false, branchAutoTitlePending: false,
        updatedAt: Date.now() };
      return guard(() => {
        const after = { ...before, [key]: [...before[key].filter(row => row[identity] !== id), record] };
        _writeMergedToDisk(after);
        try { writeBackup(record); }
        catch (error) { _writeMergedToDisk(before); throw error; }
        return record;
      });
    } finally { await releaseLockAsync(handle, LOCK_FILE); }
  });
  _saveQueue = task.catch(error => console.warn('[title-store] save failed:', error.message));
  return task;
}

module.exports = {
  lastLoadRecovery,
  _resetBackupForTest,
  BACKUP_FILE,
  setSaveMinInterval,
  getSaveMinInterval: () => saveMinIntervalMs,
  _pendingSaveDueAt: () => (saveDebounceTimer ? saveDebounceDueAt : 0),
  load,
  loadAndSelfHeal,
  save,
  onSaveHealth,
  commitTitle,
  flushPending,
  saveForRestart,
  mergeState,
  markRemovedSession,
  markRemovedMeeting,
  unmarkRemoved,
  isMarkedRemovedSession,
  isMarkedRemovedMeeting,
  STATE_FILE,
  LOCK_FILE,
  CURRENT_VERSION,
};
