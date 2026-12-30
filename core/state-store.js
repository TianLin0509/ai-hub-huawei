const fs = require('fs');
const path = require('path');
const { getHubDataDir } = require('./data-dir');
const { renameSync, rename } = require('./fs-rename-retry');
const { readTextSync, readText } = require('./safe-read');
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
const DELETED_LEDGER_FILE = path.join(STATE_DIR, 'session-tail-deleted.json');
const DELETED_LEDGER_MAX = 4000;
let _deletedLedger = null;

function _readDeletedLedger() {
  if (_deletedLedger) return _deletedLedger;
  let sessions = [], meetings = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(DELETED_LEDGER_FILE, 'utf8'));
    if (Array.isArray(parsed?.sessions)) sessions = parsed.sessions.filter(x => typeof x === 'string' && x);
    if (Array.isArray(parsed?.meetings)) meetings = parsed.meetings.filter(x => typeof x === 'string' && x);
  } catch { /* 首次或无记录 */ }
  _deletedLedger = { sessions: new Set(sessions), meetings: new Set(meetings) };
  return _deletedLedger;
}
function _writeDeletedLedger() {
  if (!_deletedLedger) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = `${DELETED_LEDGER_FILE}.${process.pid}.tmp`;
    const payload = {
      at: Date.now(),
      sessions: [..._deletedLedger.sessions].slice(-DELETED_LEDGER_MAX),
      meetings: [..._deletedLedger.meetings].slice(-DELETED_LEDGER_MAX),
    };
    fs.writeFileSync(tmp, JSON.stringify(payload));
    try { renameSync(tmp, DELETED_LEDGER_FILE); }
    finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {} }
  } catch (error) { console.warn('[hub] 删除记录没写成：', error && error.message); }
}
function recordDeletedSession(hubId) {
  if (!hubId) return;
  const ledger = _readDeletedLedger();
  if (ledger.sessions.has(hubId)) return;
  ledger.sessions.add(hubId);
  _writeDeletedLedger();
}
function recordDeletedMeeting(meetingId) {
  if (!meetingId) return;
  const ledger = _readDeletedLedger();
  if (ledger.meetings.has(meetingId)) return;
  ledger.meetings.add(meetingId);
  _writeDeletedLedger();
}
function clearDeletedSession(hubId) {
  if (!hubId) return;
  const ledger = _readDeletedLedger();
  if (ledger.sessions.delete(hubId)) _writeDeletedLedger();
}
function clearDeletedMeeting(meetingId) {
  if (!meetingId) return;
  const ledger = _readDeletedLedger();
  if (ledger.meetings.delete(meetingId)) _writeDeletedLedger();
}

function markRemovedSession(hubId) { if (hubId) { _removedSessionIds.add(hubId); recordDeletedSession(hubId); } }
function markRemovedMeeting(meetingId) { if (meetingId) { _removedMeetingIds.add(meetingId); recordDeletedMeeting(meetingId); } }
// 2026-05-07 多方审查 fix：暴露 isMarked* 给 session-store/meeting-store 的 markDirty
//   做防御。renderer schedulePersist 是 400ms 防抖的，close-meeting 同步标记 removed
//   后，紧随其后的 persist-sessions IPC 可能仍带着已删 hubId（renderer 的 sessions
//   Map 还没收到 session-closed 事件就 send 了），main.js 会调 markDirty(sid, ...)，
//   把刚删的 per-session JSON 又写回来。markDirty 检查这个集合，跳过即可。
//   注意：成功写入后清理 set，所以这道防御只在 save 周期内有效；正常 save 完成后，
//   下一轮 persist-sessions 已经 diff 出 sid → 走 removed 路径，文件再次被删。
// 「最近删除」恢复了群聊（负责人 #1099 P0-2）：撤掉还没写进总表的删除标记。
function unmarkRemoved(id) {
  _removedSessionIds.delete(id);
  _removedMeetingIds.delete(id);
  const ledger = _readDeletedLedger();
  if (ledger.sessions.delete(id) || ledger.meetings.delete(id)) _writeDeletedLedger();
}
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
  try { contents = readTextSync(STATE_FILE); }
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

// 只有文件不在、或读出来内容是坏的，才走备份恢复。文件在但读不到（被杀毒、同步盘占用，权限被拒）时它多半是好的：
// 先短暂重试，仍读不到就抛出（2026-12-30）。以前当成损坏，会拿空表或旧备份盖掉完好的总表。
// waitMs：同步读会占住主线程，默认只等 0.15 秒；启动时窗口还没出来、退出时界面已关，由调用方给长一些。
const BOOT_READ_WAIT_MS = 2000;
const QUIT_READ_WAIT_MS = 1000;
function _readDiskState({ waitMs, ...opts } = {}) {
  let raw;
  try { raw = readTextSync(STATE_FILE, { waitMs }); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return _recoverFromBackup(error, opts);
  }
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
  try { raw = await readText(STATE_FILE); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return _recoverFromBackup(error, opts);
  }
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
async function _keepEmptyOverBakAsync(count) {
  if (count !== 0) return false;
  let old = '';
  try { old = await fs.promises.readFile(BACKUP_FILE, 'utf8'); } catch { /* 没有旧 .bak */ }
  return _entryCount(old) > 0;
}

// 2026-12-30：只有一份 10 分钟一换的 .bak 不够，发现会话变少时它多半已被变少后的总表盖掉。另外两档只复制文件，不解析：
//   每日首份 .bak.daily-<日期>：当天第一次覆盖总表之前的那份，留最近 5 份；空的总表不占名额。
//   骤减前 .bak.before-drop-<时刻>：这次写入会让会话加群聊少 5 条以上且超过 20%，先留一份，留最近 5 份，不限频。
// 只留副本，不拦删除；没留成只记日志，照常保存。调用方都拿着总表的写锁，不会和别的窗口撞名。
const LAYER_KEEP = 5;
let _dailyDone = '';
let _holdBackup = false;   // .bak 里可能还有没接回来的会话（_recoverLostTail 这次没能核对）：本次运行不覆盖它
function _isDrop(before, after) { return before - after >= 5 && before - after > before * 0.2; }
function _layerTargets(diskCount, nextCount) {
  if (!_diskHealthy || !(diskCount > 0)) return [];
  const targets = [], now = new Date();
  const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  if (_dailyDone !== day) {
    if (fs.existsSync(`${BACKUP_FILE}.daily-${day}`)) _dailyDone = day;
    else targets.push({ prefix: '.daily-', file: `${BACKUP_FILE}.daily-${day}`, day });
  }
  if (typeof nextCount === 'number' && _isDrop(diskCount, nextCount)) {
    let at = now.getTime();
    while (fs.existsSync(`${BACKUP_FILE}.before-drop-${at}`)) at += 1;
    targets.push({ prefix: '.before-drop-', file: `${BACKUP_FILE}.before-drop-${at}` });
  }
  return targets;
}
function _expiredLayers(names, prefix) {
  const base = path.basename(BACKUP_FILE) + prefix;
  return names.filter(name => name.startsWith(base) && /^\d+$/.test(name.slice(base.length)))
    .sort().slice(0, -LAYER_KEEP).map(name => path.join(STATE_DIR, name));
}
function _layerFailed(error) { console.warn('[hub] 总表的分层备份没写成，照常保存：', error && error.message); }
function _backupLayers(diskCount, nextCount) {
  try {
    for (const target of _layerTargets(diskCount, nextCount)) {
      const tmp = target.file + '.tmp';
      try {
        fs.copyFileSync(STATE_FILE, tmp);
        renameSync(tmp, target.file);
        if (target.day) _dailyDone = target.day;
        for (const old of _expiredLayers(fs.readdirSync(STATE_DIR), target.prefix)) fs.rmSync(old, { force: true });
      } catch (error) { _layerFailed(error); try { fs.rmSync(tmp, { force: true }); } catch { /* 下次再清 */ } }
    }
  } catch (error) { _layerFailed(error); }
}
async function _backupLayersAsync(diskCount, nextCount) {
  try {
    for (const target of _layerTargets(diskCount, nextCount)) {
      const tmp = target.file + '.tmp';
      try {
        await fs.promises.copyFile(STATE_FILE, tmp);
        await rename(tmp, target.file);
        if (target.day) _dailyDone = target.day;
        for (const old of _expiredLayers(await fs.promises.readdir(STATE_DIR), target.prefix)) await fs.promises.rm(old, { force: true });
      } catch (error) { _layerFailed(error); try { await fs.promises.rm(tmp, { force: true }); } catch { /* 下次再清 */ } }
    }
  } catch (error) { _layerFailed(error); }
}
function _backupBeforeWrite(diskCount) {
  if (!_diskHealthy || _holdBackup || Date.now() - _lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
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
  if (!_diskHealthy || _holdBackup || Date.now() - _lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
  const tmp = BACKUP_FILE + '.tmp';
  try {
    if (await _keepEmptyOverBakAsync(diskCount)) { _lastBackupAt = Date.now(); return; }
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
function _resetBackupForTest() {
  _lastBackupAt = 0; _diskHealthy = false; _loadRecovery = null; _diskCache = null; _dailyDone = ''; _holdBackup = false;
  _deletedLedger = null; _removedSessionIds.clear(); _removedMeetingIds.clear();
}

function _normalizeState(parsed) {
  if (!Array.isArray(parsed.sessions)) parsed.sessions = [];
  parsed.sessions = parsed.sessions.filter(s => s && typeof s === 'object').map((session) => {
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
  }).filter(s => s && typeof s === 'object');
  if (!Array.isArray(parsed.meetings)) parsed.meetings = [];
  parsed.meetings = parsed.meetings.filter(m => m && typeof m === 'object');
  for (const m of parsed.meetings) {
    if (typeof m.updatedAt !== 'number') m.updatedAt = 0;
  }
  if (!parsed.immersiveByMeeting || typeof parsed.immersiveByMeeting !== 'object') parsed.immersiveByMeeting = {};
  return parsed;
}

function load() {
  return _readDiskState();
}

// 5.6.418–5.6.421：历史会话加载到第一条型号已下架的会话就中断，随后的保存把它和后面的都删了。
// 升级后第一次启动时，若 .bak 还留着就接回来：起点必须是「总表里缺、型号又确实不可用、也没被用户显式删除」的那条；
// 若起点之前总表里已经留着另一条型号已下架的会话，说明总表是由不中断的加载器写出的，缺的是用户自己删的。
// 起点之后还在总表里的（用户重新打开过）跳过，在「最近删除」或删除账本里的不带回。只做一次。
const TAIL_RECOVERY_MARK = path.join(STATE_DIR, 'session-tail-recovery.json');
function _stoppedOldLoader(session) {
  try { require('./session-capabilities').sessionModelId(session, { strict: true }); return false; }
  catch { return true; }
}
function _recoverLostTail(disk) {
  if (fs.existsSync(TAIL_RECOVERY_MARK)) return;
  let restored = 0, copy = '';
  try {
    const rows = _normalizeState(_parseValid(fs.readFileSync(BACKUP_FILE, 'utf8'))).sessions.filter(s => s?.hubId);
    const diskById = new Map(disk.sessions.filter(s => s?.hubId).map(s => [s.hubId, s]));
    const present = new Set(diskById.keys());
    if (rows.some(s => !present.has(s.hubId))) {
      // 这次启动的保存会覆盖 .bak：先另存一份，没认出来的也还能手工找回。
      copy = `${BACKUP_FILE}.kept-${Date.now()}`;
      fs.copyFileSync(BACKUP_FILE, copy);
      const trashed = new Set(require('./meeting-trash').listTrash(STATE_DIR).flatMap(t => (t.members || []).map(m => m.sid)));
      const excluded = new Set([...trashed, ..._readDeletedLedger().sessions]);
      const from = rows.findIndex(s => !present.has(s.hubId) && !excluded.has(s.hubId) && _stoppedOldLoader(s));
      const survivedEarlierRetired = from > 0 && rows.slice(0, from).some(s => diskById.has(s.hubId) && _stoppedOldLoader(diskById.get(s.hubId)));
      const lost = (from < 0 || survivedEarlierRetired) ? [] : rows.slice(from).filter(s => !present.has(s.hubId) && !excluded.has(s.hubId));
      disk.sessions.push(...lost);
      restored = lost.length;
      if (restored) _loadRecovery = { at: Date.now(), tailRestored: restored, copy };
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('[hub] 核对会话备份失败：', error.message);
      // .bak 在但没读到或没另存成（被占用、磁盘满）：它可能是唯一还有全部会话的一份，下次启动再核对，这之前不覆盖。
      if (error.code) _holdBackup = true;
      return;
    }
  }
  try { fs.writeFileSync(TAIL_RECOVERY_MARK, JSON.stringify({ at: Date.now(), restored, copy })); }
  catch (error) { console.warn('[hub] 会话找回标记没写成：', error.message); }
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
  let haveLock = fd != null;
  try {
    let disk, readError = null;
    try { disk = _readDiskState({ waitMs: BOOT_READ_WAIT_MS }); }
    catch (error) {
      // 总表在但读不到：按各会话、各群聊自己的文件先开起来，这次启动什么都不写（不拿旧备份顶替，免得删掉的又回来）。
      // main.js 看到 storageWriteError 是占用类错误会提示并每 5 秒重试；写之前会先和盘上那份合并，盘上的条目不丢。
      console.warn('[hub] 启动时 state.json 读不到，先不写盘：', error.code || '', error.message);
      readError = error;
      haveLock = false;
      disk = defaultState();
    }
    const diskCount = _stateCount(disk);
    // 2026-05-07 maintainer：保留盘上原始 cleanShutdown，让 main.js 看到 reboot 是不是
    //   优雅退出。下方 disk.cleanShutdown=false 会立即翻 flag，不能影响这个值。
    const originalCleanShutdown = !!disk.cleanShutdown;
    if (haveLock) _recoverLostTail(disk);
    // 这次没能核对备份（没拿到锁、总表读不到）：随后的保存不能先把 .bak 盖掉。
    else if (!fs.existsSync(TAIL_RECOVERY_MARK) && fs.existsSync(BACKUP_FILE)) _holdBackup = true;

    // 单个文件内容坏了、总表里还有这一条：坏文件另存，用总表里的写回（2026-12-30）。总表里也没有的原样留着，不动。
    const repairCorrupt = (ids, find, repair) => {
      if (!haveLock || typeof repair !== 'function') return;
      for (const id of ids) {
        const good = find(id);
        if (!good) continue;
        try { if (canEditSession(good)) repair(id, good); }
        catch (error) { console.warn(`[hub] 损坏的记录文件 ${id} 没能修好：`, error.message); }
      }
    };

    // session orphans — listSessionFilesWithData 内部已 try/catch（损坏 JSON skip）；
    //   再外层裹一道防御，万一目录权限错也不让 boot 死掉。
    const deletedLedger = _readDeletedLedger();
    if (sessionStore && typeof sessionStore.listSessionFilesWithData === 'function') {
      try {
        const onDisk = new Set(disk.sessions.map(s => s?.hubId).filter(Boolean));
        const corrupt = [];
        const fromFiles = sessionStore.listSessionFilesWithData({ onCorrupt: id => corrupt.push(id) });
        for (const data of fromFiles) {
          if (!data || !data.hubId) continue;
          if (onDisk.has(data.hubId)) {
            const i = disk.sessions.findIndex(s => s?.hubId === data.hubId);
            if (i >= 0) {
              const prior = disk.sessions[i];
              const winner = (data.updatedAt || 0) > (prior.updatedAt || 0) ? { ...prior, ...data } : prior;
              disk.sessions[i] = preserveTitleMetadata(preserveLatestInteraction(winner, prior, data), winner === prior ? data : prior);
            }
          } else if (deletedLedger.sessions.has(data.hubId)) {
            if (haveLock) sessionStore.deleteSessionFile?.(data.hubId);
          } else {
            disk.sessions.push({ ...data });
          }
        }
        repairCorrupt(corrupt, id => disk.sessions.find(s => s?.hubId === id), sessionStore.repairCorruptSessionFile);
      } catch (e) {
        console.warn('[hub] session-store self-heal scan failed:', e.message);
      }
    }

    let meetingBackups = [];
    // meeting orphans
    if (meetingStore && typeof meetingStore.listMeetingFilesWithData === 'function') {
      try {
        const onDisk = new Set(disk.meetings.map(m => m?.id).filter(Boolean));
        const corrupt = [];
        const fromFiles = meetingStore.listMeetingFilesWithData({ onCorrupt: id => corrupt.push(id) });
        meetingBackups = fromFiles;
        const badTitle = m => typeof m?.title !== 'string' || !m.title.trim();
        const goodTitle = m => typeof m?.title === 'string' && !!m.title.trim();
        const badSubs = m => !Array.isArray(m?.subSessions) || !m.subSessions.every(x => typeof x === 'string');
        const goodSubs = m => Array.isArray(m?.subSessions) && m.subSessions.every(x => typeof x === 'string');
        for (const data of fromFiles) {
          if (!data || !data.id) continue;
          if (onDisk.has(data.id)) {
            const i = disk.meetings.findIndex(m => m?.id === data.id);
            if (i >= 0 && (data.updatedAt || 0) > (disk.meetings[i].updatedAt || 0)) {
              // v2 文件版字段更全（含 title/scene/createdAt/...），覆盖式合并；若文件侧字段损坏则保留总表完好值
              const prior = disk.meetings[i];
              let merged = preserveTitleMetadata({ ...prior, ...data }, prior);
              if (badTitle(merged) && goodTitle(prior)) merged = { ...merged, title: prior.title };
              if (badSubs(merged) && goodSubs(prior)) merged = { ...merged, subSessions: prior.subSessions };
              disk.meetings[i] = merged;
            } else if (i >= 0) {
              let healed = preserveTitleMetadata(disk.meetings[i], data);
              if (badTitle(healed) && goodTitle(data)) healed = { ...healed, title: data.title };
              if (badSubs(healed) && goodSubs(data)) healed = { ...healed, subSessions: data.subSessions };
              disk.meetings[i] = healed;
            }
          } else if (deletedLedger.meetings.has(data.id)) {
            if (haveLock) meetingStore.deleteMeetingFile?.(data.id);
          } else if ((data.schemaVersion || 0) >= 2) {
            // v2 文件包含完整字段，可单独还原
            disk.meetings.push({ ...data });
          }
          // v1 only 文件无 state.json 条目 → 字段不全，跳过避免画残缺侧边栏
        }
        repairCorrupt(corrupt, id => disk.meetings.find(m => m?.id === id), meetingStore.repairCorruptMeetingFile);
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
      try { _writeMergedToDisk(disk, diskCount); }
      catch (error) {
        console.warn('[hub] loadAndSelfHeal: state.json 写入失败，用内存状态继续：', error && error.code || '', error && error.message);
        disk.storageWriteError = { code: error && error.code || '', message: String(error && error.message || error) };
      }
    } else if (readError) {
      disk.storageWriteError = { code: readError.code || '', message: readError.message };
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
  for (const m of diskState.meetings || []) if (m && m.id && !(m.creationPending && !m.subSessions?.length)) meetByMtgId.set(m.id, m);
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
    _backupLayers(diskCount, _stateCount(state));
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
    await _backupLayersAsync(diskCount, _stateCount(state));
    await rename(tmp, STATE_FILE);
    _diskHealthy = true;
  } finally {
    try { await fs.promises.unlink(tmp); } catch {}
  }
}

function _stampUpdatedAt(state) {
  const now = Date.now();
  if (Array.isArray(state.sessions)) {
    for (const s of state.sessions) if (s && typeof s === 'object' && typeof s.updatedAt !== 'number') s.updatedAt = now;
  }
  if (Array.isArray(state.meetings)) {
    for (const m of state.meetings) if (m && typeof m === 'object' && typeof m.updatedAt !== 'number') m.updatedAt = now;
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

function _saveImpl(state, { strict = false } = {}) {
  _stampUpdatedAt(state);

  // Reserved for boot/final shutdown and tests. It may wait longer than a
  // normal async save, but it must never write without mutual exclusion.
  const fd = acquireLock(LOCK_FILE, { retries: 1200, retryDelayMs: 10 });
  if (fd == null) {
    saveFailed(null, saveGeneration);
    console.warn('[hub] state save skipped: lock unavailable; refusing unsafe no-lock write');
    if (strict) throw new Error('state.json 保存锁不可用');
    return;
  }

  try {
    const disk = _readDiskState({ forSave: true, waitMs: QUIT_READ_WAIT_MS });
    const removed = _snapshotRemoved();
    const diskCount = _stateCount(disk);
    const merged = mergeState(disk, state, removed);
    _writeMergedToDisk(merged, diskCount);
    saveOk(removed);
  } catch (e) {
    saveFailed(null, saveGeneration);
    console.warn('[hub] state save failed:', e.message);
    if (strict) throw e;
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

// strict（只对 sync 有效）：没写成就抛出。退出收尾用它，才知道最后这份到底存没存上。
function save(state, { sync = false, strict = false } = {}) {
  supersedeRetry();
  _pendingState = state;
  if (sync) {
    if (saveDebounceTimer) { clearTimeout(saveDebounceTimer); saveDebounceTimer = null; }
    _pendingState = null;
    _saveImpl(state, { strict });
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
        _writeMergedToDisk(after, _stateCount(before));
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
  recordDeletedSession,
  recordDeletedMeeting,
  clearDeletedSession,
  clearDeletedMeeting,
  unmarkRemoved,
  isMarkedRemovedSession,
  isMarkedRemovedMeeting,
  STATE_FILE,
  LOCK_FILE,
  CURRENT_VERSION,
};
