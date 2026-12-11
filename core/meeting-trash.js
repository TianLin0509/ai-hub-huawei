'use strict';

// 群聊「最近删除」（负责人 #1075 方案 A，反馈 #775「群聊从目录消失、找不回」）。
// 删除群聊时，先把它的文件原样复制进 <数据目录>/trash/meetings/<群聊号>-<时刻>/（按原来的相对路径摆放，另写 manifest.json），
// 复制成功了才继续原来的删除；复制失败就整件不删（main/ipc/meeting-handlers.js close-meeting）。
// 恢复 = 把这些文件放回原处、删掉这份回收记录；Hub 重启时启动自愈（core/state-store.js loadAndSelfHeal）
// 会把 meetings/、sessions/ 里不在总表上的群聊和会话合回来，所以恢复后「重启 Hub 后会出现在左侧」。
// 回收记录保留 TRASH_DAYS 天，过期在启动时和打开列表时清掉。
// 2026-12-10（Issue #89 侧栏批量删除）：单个会话也能收进同一个「最近删除」——manifest 带 kind: 'session'，
// 成员名单里只有它自己，恢复、彻底删除、过期清理与群聊共用同一套逻辑。
const fs = require('node:fs');
const path = require('node:path');

const TRASH_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const ENTRY_ID = /^[A-Za-z0-9_-]{1,200}-\d{10,16}$/;

// 本次运行里刚恢复的群聊和成员会话号（负责人 #1099 P0-2）。恢复后到重启前，群聊不在群聊管理器里，
// 界面迟到的一次存盘（快照里没有它们）会把刚放回的文件当成「已删除」再删一遍；存盘层见到这里的号就不删。
const restoredIds = new Set();
function isRestored(id) { return !!id && restoredIds.has(id); }

function trashRoot(dataDir) { return path.join(dataDir, 'trash', 'meetings'); }
function entryDir(dataDir, entryId) {
  if (!ENTRY_ID.test(String(entryId || ''))) throw new Error('回收记录编号无效');
  return path.join(trashRoot(dataDir), entryId);
}
// 只认数据目录里的文件，写成相对路径（恢复时拼回去，不会被改成数据目录之外的地方）。
function relInside(dataDir, file) {
  const rel = path.relative(path.resolve(dataDir), path.resolve(file));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

// files：要收进回收站的绝对路径（不存在的跳过）。返回回收记录；复制出错直接抛，调用方据此整件不删。
// missing：删除时盘上就没有会话记录的成员号（恢复后这些成员缺，恢复结果照实说）。
function trashMeeting({ dataDir, meetingId, title = '', members = [], files = [], missing = [], now = Date.now() }) {
  if (!dataDir || !meetingId) throw new Error('缺少数据目录或群聊编号');
  const id = `${meetingId}-${now}`;
  const dir = entryDir(dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const kept = [];
  try {
    for (const file of files) {
      const rel = relInside(dataDir, file);
      if (!rel || !fs.existsSync(file)) continue;
      const target = path.join(dir, 'files', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
      kept.push(rel);
    }
    const manifest = { id, meetingId, title: String(title || ''), deletedAt: now, members: members.map(m => ({ sid: String(m.sid || ''), title: String(m.title || '') })), files: kept,
      missingMembers: missing.map(String) };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return manifest;
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 半截的回收记录不留 */ }
    throw error;
  }
}

// 会话收进「最近删除」：files 一般只有 sessions/<会话号>.json。复制出错直接抛，调用方据此整件不删。
function trashSession({ dataDir, sessionId, title = '', files = [], draft = null, now = Date.now() }) {
  if (!dataDir || !sessionId) throw new Error('缺少数据目录或会话编号');
  // 同一会话同一毫秒再删一次（极少见）：时刻往后挪，不覆盖已有的回收记录。
  while (fs.existsSync(path.join(trashRoot(dataDir), `${sessionId}-${now}`))) now += 1;
  const id = `${sessionId}-${now}`;
  const dir = entryDir(dataDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const kept = [];
  try {
    for (const file of files) {
      const rel = relInside(dataDir, file);
      if (!rel || !fs.existsSync(file)) continue;
      const target = path.join(dir, 'files', rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(file, target);
      kept.push(rel);
    }
    if (!kept.length) throw Object.assign(new Error('会话记录不在磁盘上'), { code: 'ENOENT' });
    // 输入框草稿（native-draft-store 里的那条）一起备份：恢复时放回，不随删除丢掉。
    const hasDraft = !!(draft && typeof draft.text === 'string' && draft.text);
    if (hasDraft) fs.writeFileSync(path.join(dir, 'draft.json'), JSON.stringify({ text: draft.text }));
    const manifest = { id, kind: 'session', sessionId, title: String(title || ''), deletedAt: now, members: [{ sid: String(sessionId), title: String(title || '') }], files: kept, missingMembers: [], hasDraft };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    return manifest;
  } catch (error) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 半截的回收记录不留 */ }
    throw error;
  }
}

function readManifest(dataDir, entryId) {
  return JSON.parse(fs.readFileSync(path.join(entryDir(dataDir, entryId), 'manifest.json'), 'utf8'));
}

function daysLeft(manifest, now = Date.now(), days = TRASH_DAYS) {
  return Math.max(0, Math.ceil((manifest.deletedAt + days * DAY_MS - now) / DAY_MS));
}

function listTrash(dataDir, { now = Date.now(), days = TRASH_DAYS } = {}) {
  sweepExpired(dataDir, { now, days });
  let names = [];
  try { names = fs.readdirSync(trashRoot(dataDir)); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!ENTRY_ID.test(name)) continue;
    try { const m = readManifest(dataDir, name); out.push({ ...m, daysLeft: daysLeft(m, now, days) }); } catch { /* 坏记录跳过 */ }
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

// 放回原处。原处已经有同名文件（同一个群聊又被建回来、或已恢复过）就整件不动，返回原因。
function restoreTrash(dataDir, entryId) {
  const dir = entryDir(dataDir, entryId);
  const manifest = readManifest(dataDir, entryId);
  const targets = manifest.files.map(rel => {
    const to = path.resolve(dataDir, rel);
    if (!relInside(dataDir, to)) throw new Error('回收记录里有数据目录之外的路径，已拒绝恢复');
    return { from: path.join(dir, 'files', rel), to, rel };
  });
  const clash = targets.find(t => fs.existsSync(t.to));
  if (clash) return { ok: false, error: 'target-exists', message: `原处已经有同名文件（${clash.rel}），没有恢复，什么都没改。` };
  const done = [];
  try {
    for (const t of targets) { fs.mkdirSync(path.dirname(t.to), { recursive: true }); fs.copyFileSync(t.from, t.to); done.push(t.to); }
    // 放回的文件逐个核对大小并刷到磁盘，确认落盘了才删回收记录。
    for (const t of targets) {
      if (fs.statSync(t.to).size !== fs.statSync(t.from).size) throw new Error(`放回的 ${t.rel} 大小不对`);
      const fd = fs.openSync(t.to, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  } catch (error) {
    for (const file of done) { try { fs.rmSync(file, { force: true }); } catch { /* 尽量撤回 */ } }
    return { ok: false, error: 'restore-failed', message: `恢复没有完成（${error.message}），已撤回放回的部分，回收记录还在。` };
  }
  const ids = [manifest.meetingId, ...(manifest.members || []).map(m => m.sid)].filter(Boolean);
  for (const id of ids) restoredIds.add(id);
  let draft = null;
  if (manifest.hasDraft) { try { draft = JSON.parse(fs.readFileSync(path.join(dir, 'draft.json'), 'utf8')); } catch { draft = null; } }
  fs.rmSync(dir, { recursive: true, force: true });
  const title = manifest.title || (manifest.kind === 'session' ? '这个会话' : '这个群聊');
  const lacking = (manifest.missingMembers || []).map(sid => (manifest.members || []).find(m => m.sid === sid)?.title || sid);
  const isSession = manifest.kind === 'session';
  return { ok: true, kind: manifest.kind || 'meeting', meetingId: manifest.meetingId, sessionId: manifest.sessionId, restoredIds: ids, title, restoredFiles: manifest.files.length, missingMembers: manifest.missingMembers || [],
    draft,
    // 会话恢复后主进程立刻推给界面（main/ipc/meeting-handlers.js），直接回到左侧；群聊仍要重启后出现。
    note: isSession ? `已恢复「${title}」，已回到左侧。` : `已恢复「${title}」，重启 Hub 后会出现在左侧。`
      + (lacking.length ? `其中 ${lacking.length} 位成员（${lacking.join('、')}）删除时没有存下会话记录，这几位恢复不回来。` : '') };
}

function purgeTrash(dataDir, entryId) {
  fs.rmSync(entryDir(dataDir, entryId), { recursive: true, force: true });
  return { ok: true };
}

function sweepExpired(dataDir, { now = Date.now(), days = TRASH_DAYS } = {}) {
  let names = [];
  try { names = fs.readdirSync(trashRoot(dataDir)); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!ENTRY_ID.test(name)) continue;
    let deletedAt = Number(name.slice(name.lastIndexOf('-') + 1));
    try { deletedAt = readManifest(dataDir, name).deletedAt || deletedAt; } catch { /* 用目录名里的时刻 */ }
    if (now - deletedAt >= days * DAY_MS) { try { fs.rmSync(path.join(trashRoot(dataDir), name), { recursive: true, force: true }); removed++; } catch { /* 下次再清 */ } }
  }
  return removed;
}

// 删除前没能收进「最近删除」时给用户看的话（负责人 #1153 第 3 项）：正文只说人话原因和结果，英文错误码、路径放进 detail（界面的「查看技术详情」）。
const DISK_REASONS = [
  [/ENOSPC/i, '磁盘满了'],
  [/EACCES|EPERM|EROFS/i, '磁盘上这个位置没有写入权限'],
  [/EBUSY|ELOCKED/i, '文件正被别的程序占用'],
];
function trashFailure(error, step = 'trash', kind = 'meeting') {
  const msg = String(error?.message || error || '');
  const raw = error?.code && !msg.includes(error.code) ? `${error.code} ${msg}` : msg;
  const reason = DISK_REASONS.find(([re]) => re.test(raw) || re.test(error?.code || ''))?.[1] || '磁盘上这个位置写不进去';
  const noun = kind === 'session' ? '会话' : '群聊';
  const what = step === 'save' ? `没能把${noun}先写到磁盘` : `没能先把${noun}放进「最近删除」`;
  return { ok: false, error: 'trash-failed', title: `${noun}没有删除`, message: `${what}（${reason}）。为了以后还能找回，这次什么都没删，${noun}还在原处。`, detail: raw };
}

module.exports = { TRASH_DAYS, isRestored, trashRoot, trashMeeting, trashSession, readManifest, listTrash, restoreTrash, purgeTrash, sweepExpired, daysLeft, trashFailure };
