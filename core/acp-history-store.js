'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { trackCheckpoints } = require('./sqlite-checkpointer');

// Keep the old JSON as a read-only migration source. Streaming updates replace
// just one item; completed turns and large tool results are never rewritten for
// an unrelated text delta. Transactions retain complete recovery information.
//
// 两种写法（2026-12-23，数据目录在机械盘上时逐段强制落盘会把主线程卡住几十秒）：
// - 关键点（sync / saveItem / saveItems / replaceTurnItems）：立即写，提交时强制落盘（FULL），并先带上攒着的流式内容。
// - 流式内容（deferItem / deferTurn）：攒 STREAM_FLUSH_MS 再写一次，只写不等落盘（NORMAL）。Hub 被强杀最多丢最后这一批；
//   断电最多丢到上一个关键点之后的流式内容。发送登记、收到确认、终态都走关键点，防重复发送的依据不变。
const STREAM_FLUSH_MS = 150;
const STREAM_FLUSH_MAX_MS = 1000;
// AI_HUB_ACP_STREAM_FLUSH_MS=0 退回逐段立即落盘的旧写法。
function streamFlushMs() {
  const raw = process.env.AI_HUB_ACP_STREAM_FLUSH_MS, value = Number(raw);
  return raw && Number.isFinite(value) && value >= 0 ? Math.min(value, STREAM_FLUSH_MAX_MS) : STREAM_FLUSH_MS;
}
class AcpHistoryStore {
  constructor(file, { onFailure = () => {}, flushMs = streamFlushMs() } = {}) {
    this.onFailure = onFailure;
    this.flushMs = flushMs;
    this.nextFlushMs = flushMs;
    this.deferredItems = new Map();
    this.deferredTurns = new Map();
    this.timer = null;
    this.fullSync = true;
    this.legacyPath = file;
    this.file = file + '.sqlite';
    fs.mkdirSync(path.dirname(file), { recursive:true });
    this.db = new DatabaseSync(this.file);
    try {
      this.db.exec(`PRAGMA busy_timeout=100; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        BEGIN;
        CREATE TABLE IF NOT EXISTS metadata (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS migration (id INTEGER PRIMARY KEY CHECK(id=1), source TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, ordinal INTEGER UNIQUE NOT NULL, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS items (turn_id TEXT NOT NULL, id TEXT NOT NULL, ordinal INTEGER NOT NULL,
          value TEXT NOT NULL, PRIMARY KEY(turn_id,id), UNIQUE(turn_id,ordinal));
        COMMIT;`);
      this.setMeta = this.db.prepare('INSERT OR REPLACE INTO metadata VALUES(1,?)');
      this.setTurn = this.db.prepare('INSERT INTO turns VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value');
      this.setItem = this.db.prepare('INSERT INTO items VALUES(?,?,?,?) ON CONFLICT(turn_id,id) DO UPDATE SET value=excluded.value');
      this.turns = new Map();
      this.items = new Map();
      this.meta = null;
      this.failure = null;
      this.written = 0;
      this.checkpoints = trackCheckpoints(this.db, this.file);
    } catch (error) { this.db.close(); throw error; }
  }
  // Deferred streaming writes always join the next transaction first, so rows
  // keep arrival order and a key point never overtakes the text before it.
  transaction(fn, { full = true } = {}) {
    if (this.failure) throw this.failure;
    clearTimeout(this.timer);
    this.timer = null;
    let begun = false;
    try {
      if (full !== this.fullSync) {
        this.db.exec('PRAGMA synchronous=' + (full ? 'FULL' : 'NORMAL'));
        this.fullSync = full;
      }
      this.db.exec('BEGIN IMMEDIATE'); begun = true;
      for (const { turnId, item } of this.deferredItems.values()) this.putItem(turnId, item);
      for (const turn of this.deferredTurns.values()) {
        const { items, ...fields } = turn, old = this.turns.get(turn.id), signature = JSON.stringify(fields);
        if (old.signature !== signature) { this.setTurn.run(turn.id, old.ordinal, signature); old.signature = signature; }
      }
      fn?.();
      this.db.exec('COMMIT');
      this.deferredItems.clear(); this.deferredTurns.clear();
      this.checkpoints.wrote(this.written);
      this.written = 0;
    } catch (error) {
      this.failure = error;
      if (begun) try { this.db.exec('ROLLBACK'); } catch (rollback) { error.rollbackError = rollback; }
      throw error;
    }
  }
  get hasDeferred() { return this.deferredItems.size > 0 || this.deferredTurns.size > 0; }
  // 流式内容：同一条只留最新的一份，到点一起写。对象按引用保存，写的时候取当时的正文。
  // now：立即写进库（连同攒着的），仍不等落盘。工具卡的开始和结束用它：次数少，又代表已做过的动作，Hub 被强杀也不能丢。
  deferItem(turnId, item, { now = false } = {}) {
    if (!this.flushMs) return this.saveItem(turnId, item);
    this.checkDeferrable(turnId);
    this.deferredItems.set(turnId + '\0' + item.id, { turnId, item });
    if (now) this.flush({ full: false }); else this.schedule();
  }
  // 只改轮次自己的字段（如上下文用量），不带条目。
  deferTurn(turn) {
    this.checkDeferrable(turn.id);
    this.deferredTurns.set(turn.id, turn);
    if (this.flushMs) this.schedule(); else this.flush();
  }
  checkDeferrable(turnId) {
    if (this.failure) throw this.failure;
    if (!this.turns.has(turnId)) throw new Error('ACP 历史缺少所属轮次');
  }
  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const start = performance.now();
      try { this.flush({ full: false }); } catch (error) { this.onFailure(error); return; }
      // 盘慢到连不等落盘的写都要排队时放宽间隔，写库最多占主线程约十分之一。
      this.nextFlushMs = Math.min(STREAM_FLUSH_MAX_MS, Math.max(this.flushMs, (performance.now() - start) * 10));
    }, this.nextFlushMs);
    this.timer.unref?.();
  }
  flush({ full = true } = {}) { if (this.hasDeferred) this.transaction(null, { full }); }
  // 读之前先写完攒着的，读到的才是最新。写不进去由会话统一报出并停下连接，读取照常返回已落盘的内容。
  flushBeforeRead() {
    if (this.failure) return;
    try { this.flush({ full: false }); } catch (error) { setImmediate(() => this.onFailure(error)); }
  }
  legacyStamp() {
    try {
      const stat = fs.statSync(this.legacyPath);
      return JSON.stringify([stat.size, stat.mtimeMs, stat.ctimeMs]);
    } catch (error) { if (error.code === 'ENOENT') return 'absent'; throw error; }
  }
  // Resolve in reverse chronological order, just like the in-memory findLast.
  // Keep the id comparison in JS: client ids may contain JSON escapes, and
  // external prompts or a tool echoing a clientId are not user submissions.
  submissionTurnId(clientId) {
    const rows = this.db.prepare(`SELECT t.id,i.value FROM turns t CROSS JOIN items i
      WHERE i.turn_id=t.id AND instr(i.value,'"clientId"')>0 ORDER BY t.ordinal DESC`);
    for (const row of rows.iterate()) {
      const item = JSON.parse(row.value);
      if (item.type === 'userMessage' && !item.externalPrompt && item.clientId === clientId) return row.id;
    }
    return null;
  }
  // A fresh, disposable reader can select the same candidate turns as
  // readTranscript before decoding large tool outputs. A writer still needs
  // every turn's ordinal, even when it only hydrates recent items.
  archiveRows({ turnId, latestTurn, limit, fromTail, submissionId }) {
    if (limit === 0) return [];
    if (typeof submissionId === 'string') {
      turnId = this.submissionTurnId(submissionId);
      if (!turnId) return [];
    }
    if (turnId) return this.db.prepare('SELECT * FROM turns WHERE id=?').all(turnId);
    if (latestTurn) return this.db.prepare('SELECT * FROM turns ORDER BY ordinal DESC LIMIT 1').all();
    if (Number.isSafeInteger(limit) && limit > 0) {
      if (fromTail === false) return this.db.prepare('SELECT * FROM turns ORDER BY ordinal LIMIT ?').all(limit);
      return this.db.prepare('SELECT * FROM turns ORDER BY ordinal DESC LIMIT ?').all(limit).reverse();
    }
    return this.db.prepare('SELECT * FROM turns ORDER BY ordinal').all();
  }
  // Used only for an evicted turn. Do not reset the live writer's indexes.
  readTurn(id) {
    this.flushBeforeRead();
    if (this.sourceStamp !== this.legacyStamp()) throw new Error('旧版 Hub 的 ACP 历史在迁移后发生变化；两份记录均已保留，请核对后恢复');
    const row = this.db.prepare('SELECT value FROM turns WHERE id=?').get(id);
    if (!row) return null;
    const items = this.db.prepare('SELECT value FROM items WHERE turn_id=? ORDER BY ordinal').all(id);
    return { ...JSON.parse(row.value), items:items.map(item => JSON.parse(item.value)) };
  }
  read(validate = () => {}, selectTurns, archive) {
    this.flushBeforeRead();
    let row = this.db.prepare('SELECT value FROM metadata WHERE id=1').get();
    // One check at open, never an output-time filesystem poll. An older Hub
    // must not silently change the JSON after this database becomes authoritative.
    this.sourceStamp = this.legacyStamp();
    const migrated = this.db.prepare('SELECT source FROM migration WHERE id=1').get();
    if (row && migrated && migrated.source !== this.sourceStamp)
      throw new Error('旧版 Hub 的 ACP 历史在迁移后发生变化；两份记录均已保留，请核对后恢复');
    if (!row && fs.existsSync(this.legacyPath)) {
      const legacy = JSON.parse(fs.readFileSync(this.legacyPath, 'utf8'));
      if (this.legacyStamp() !== this.sourceStamp) throw new Error('旧版 Hub 正在更新 ACP 历史，请待该会话停止写入后恢复');
      validate(legacy);
      this.sync(legacy);
      row = { value:this.meta };
    }
    if (!row) return null;
    const metadata = JSON.parse(row.value);
    validate(metadata);
    this.meta = row.value;
    this.turns.clear(); this.items.clear();
    // Keep the complete ordinal index for sync(), but hydrate only the items
    // needed by a resumed session. Archive reads and forks request every turn.
    const headers = new Map();
    const rows = archive ? this.archiveRows(archive) : this.db.prepare('SELECT * FROM turns ORDER BY ordinal').all();
    for (const turn of rows) {
      this.turns.set(turn.id, { ordinal:turn.ordinal, signature:turn.value });
      headers.set(turn.id, JSON.parse(turn.value));
    }
    selectTurns?.(headers);
    const loadItems = this.db.prepare('SELECT id,ordinal,value FROM items WHERE turn_id=? ORDER BY ordinal');
    const turns = Array.from(headers, ([id, fields]) => {
      const items = loadItems.all(id).map(item => {
        this.items.set(id + '\0' + item.id, item.ordinal);
        return JSON.parse(item.value);
      });
      return { ...fields, items };
    });
    return { ...metadata, turns };
  }
  putItem(turnId, item) {
    if (!this.turns.has(turnId)) throw new Error('ACP 历史缺少所属轮次');
    const key = turnId + '\0' + item.id;
    let ordinal = this.items.get(key);
    if (ordinal == null) {
      ordinal = this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 AS ordinal FROM items WHERE turn_id=?').get(turnId).ordinal;
    }
    const value = JSON.stringify(item);
    this.setItem.run(turnId, item.id, ordinal, value);
    this.written += value.length * 2; // 中文按 3 字节、英文按 1 字节的折中估计，只用来决定何时整理日志
    this.items.set(key, ordinal);
  }
  saveItem(turnId, item) { this.saveItems(turnId, [item]); }
  saveItems(turnId, items) {
    if (items.length) this.transaction(() => { for (const item of items) this.putItem(turnId, item); });
  }
  // 整轮条目换成给定的这一份（核对后改了正文的轮次）：先删库里和缓存里该轮的旧条目再写，重开会话不再复活旧正文（复核 97ada9d7a P1-2）。
  replaceTurnItems(turnId, items) {
    this.transaction(() => {
      if (!this.turns.has(turnId)) throw new Error('ACP 历史缺少所属轮次');
      this.db.prepare('DELETE FROM items WHERE turn_id=?').run(turnId);
      for (const key of [...this.items.keys()]) if (key.startsWith(turnId + '\0')) this.items.delete(key);
      for (const item of items) this.putItem(turnId, item);
    });
  }
  sync(snapshot, append) {
    const { turns, ...metadata } = snapshot;
    const meta = JSON.stringify(metadata);
    const changed = [];
    for (const turn of turns) {
      const { items, ...fields } = turn;
      const signature = JSON.stringify(fields);
      const old = this.turns.get(turn.id);
      if (old?.signature !== signature) changed.push({turn,signature,old});
    }
    if (!append && meta === this.meta && !changed.length) return this.flush();
    this.transaction(() => {
      if (this.meta == null) this.db.prepare('INSERT OR IGNORE INTO migration VALUES(1,?)').run(this.sourceStamp ?? this.legacyStamp());
      if (meta !== this.meta) this.setMeta.run(meta);
      for (const {turn,signature,old} of changed) {
        const ordinal = old?.ordinal ?? this.turns.size;
        this.setTurn.run(turn.id, ordinal, signature);
        this.turns.set(turn.id, {ordinal,signature});
        if (!old) for (const item of turn.items || []) this.putItem(turn.id, item);
      }
      // A steering message belongs to an existing turn. Its item, receipt
      // and removal from pendingPrompts must survive or roll back together.
      if (append) this.putItem(append.turnId,append.item);
    });
    this.meta = meta;
  }
  close() {
    // 正常关闭前会话已走过关键点；这里兜住没经过关键点就关的情况。写不进去也要把库关掉。
    try { if (!this.failure) this.flush(); }
    catch (error) { console.warn('[acp-history] 关闭前保存失败：', error.message); }
    finally { clearTimeout(this.timer); this.timer = null; this.checkpoints.close(); this.db.close(); }
  }
}
module.exports = { AcpHistoryStore, STREAM_FLUSH_MS, STREAM_FLUSH_MAX_MS };
