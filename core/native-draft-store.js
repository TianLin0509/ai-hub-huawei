'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { getHubDataDir } = require('./data-dir');

// 草稿库总量上限：单条已限 16 MB，全库再限 64 MB，防止删不掉的旧稿常年累积。超了拒存（框里的字还在，界面给复制按钮），不挤掉别人的稿。
const TOTAL_LIMIT_BYTES = 64 * 1024 * 1024;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(id);

class NativeDraftStore {
  constructor(root = getHubDataDir()) {
    fs.mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, 'native-input-drafts.sqlite'));
    try {
      // Every keystroke in a native composer commits here on Main's thread.
      // FULL fsyncs each commit (5 ms idle, 100 ms measured under transcript
      // I/O) and stalls all IPC, typing included. WAL+NORMAL still keeps every
      // commit across a Hub crash; only an OS crash or power loss can drop the
      // last few keystrokes of a draft.
      this.db.exec('PRAGMA busy_timeout=1000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
      this.db.exec('CREATE TABLE IF NOT EXISTS drafts (session_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, text TEXT NOT NULL)');
    } catch (error) { this.db.close(); throw error; }
  }
  read(sessionId) {
    if (!validId(sessionId)) throw new Error('Invalid draft session ID');
    const row = this.db.prepare('SELECT revision,text FROM drafts WHERE session_id=?').get(sessionId);
    return row ? { revision: row.revision, text: row.text } : { revision: 0, text: null };
  }
  save(sessionId, text, revision) {
    if (!validId(sessionId)) throw new Error('Invalid draft session ID');
    const bytes = typeof text === 'string' ? Buffer.byteLength(text, 'utf8') : Infinity;
    if (bytes > 16 * 1024 * 1024
        || !Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) throw new Error('Invalid draft payload');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // 正常保存只查版本号。只有冲突时才把旧正文读进 JS。
      const row = this.db.prepare('SELECT revision FROM drafts WHERE session_id=?').get(sessionId);
      if ((row?.revision ?? 0) !== revision) {
        const current = this.read(sessionId);
        const error = new Error('草稿已被其他窗口修改；本框内容未覆盖已保存的版本，请先复制保存');
        error.code = 'NATIVE_DRAFT_CONFLICT'; error.current = current; throw error;
      }
      // UTF-8 库直接从记录头取字节数，避免每次按键都加载其他会话的正文。
      const others = this.db.prepare('SELECT COALESCE(SUM(octet_length(text)),0) AS n FROM drafts WHERE session_id<>?').get(sessionId).n;
      if (others + bytes > this.totalLimit) {
        const error = new Error('草稿库已满'); error.code = 'NATIVE_DRAFT_QUOTA'; throw error;
      }
      const next = { revision: revision + 1, text };
      this.db.prepare('INSERT INTO drafts(session_id,revision,text) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision,text=excluded.text')
        .run(sessionId, next.revision, text);
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); }
      catch (rollbackError) { error.message += '; draft rollback failed: ' + rollbackError.message; }
      throw error;
    }
  }
  delete(sessionId) {
    if (!validId(sessionId)) return false;
    return this.db.prepare('DELETE FROM drafts WHERE session_id=?').run(sessionId).changes > 0;
  }
  ids() { return this.db.prepare('SELECT session_id FROM drafts').all().map(r => r.session_id); }
  // 删掉 keep(id) 为假的草稿（会话已不存在的孤儿）；返回删掉的条数。
  prune(keep) {
    let removed = 0;
    for (const id of this.ids()) if (!keep(id) && this.delete(id)) removed++;
    return removed;
  }
  close() { this.db.close(); }
}
NativeDraftStore.prototype.totalLimit = TOTAL_LIMIT_BYTES;

// ── 主进程共用的一份草稿库 + 已删会话名单 ─────────────────────────────
let shared = null;
const forgotten = new Set();

// 启动后第一次用草稿库时清孤儿：会话 id 既不在 state.json 里、也没有 sessions/<id>.json 的草稿删掉。
// state.json 读不到或是空的就不清（宁可留着，不误删）。
function pruneOrphans(store) {
  let stateText = '';
  try { stateText = fs.readFileSync(require('./state-store').STATE_FILE, 'utf8'); } catch { return 0; }
  if (!stateText.includes('"sessions"')) return 0;
  let files = new Set();
  try { files = new Set(require('./session-store').listSessionFiles()); } catch {}
  return store.prune(id => files.has(id) || stateText.includes('"' + id + '"'));
}

// prune：只有输入框读写草稿这条主路径传 true（Hub 已在跑、state.json 已就位）；删会话等旁路只开库不清孤儿。
function sharedDraftStore({ root, logger = console, prune = false } = {}) {
  if (shared) return shared;
  shared = new NativeDraftStore(root);
  if (prune) try {
    const removed = pruneOrphans(shared);
    if (removed) logger.log?.(`[native-draft] 清掉 ${removed} 条已删除会话的草稿`);
  } catch (error) { logger.warn?.('[native-draft] 清理孤儿草稿失败：' + error.message); }
  return shared;
}

// 永久删除会话时调用：删草稿行，并记住这个 id，之后迟到的保存一律拒收（不让删掉的会话复活一条草稿）。
function forgetSessionDraft(sessionId, opts) {
  if (!validId(sessionId)) return;
  forgotten.add(sessionId);
  sharedDraftStore(opts).delete(sessionId);
}
const isForgottenSession = sessionId => forgotten.has(sessionId);
// 从「最近删除」恢复会话时调用（Issue #89）：撤掉「已忘记」，并把删除前备份的草稿放回（库里已有同名草稿就不覆盖）。
function unforgetSessionDraft(sessionId, draft = null, opts) {
  if (!validId(sessionId)) return false;
  forgotten.delete(sessionId);
  if (!draft || typeof draft.text !== 'string' || !draft.text) return false;
  const store = sharedDraftStore(opts);
  const current = store.read(sessionId);
  if (current.text) return false;
  store.save(sessionId, draft.text, current.revision);
  return true;
}
function closeSharedDraftStore() { try { shared?.close(); } catch {} shared = null; }
function _resetSharedForTest() { closeSharedDraftStore(); forgotten.clear(); }

module.exports = { NativeDraftStore, TOTAL_LIMIT_BYTES, sharedDraftStore, forgetSessionDraft, unforgetSessionDraft, isForgottenSession, pruneOrphans, closeSharedDraftStore, _resetSharedForTest };
