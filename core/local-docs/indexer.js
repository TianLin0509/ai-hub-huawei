'use strict';
// 本地资料夹 · 索引与检索引擎（core/local-docs/indexer.js，2026-12-09）。
// - 存储：Node 内置 node:sqlite（DatabaseSync）+ FTS5 全文表，BM25 排序；零第三方依赖。
// - 中文：不带词典，汉字连续串切成双字词（单字串保留单字）；英文、数字、技术代号整词小写。
// - 增量：按 (mtimeMs, size) 对账，未改动的文件不重解析；删掉的文件移出索引；每处理几个文件让出一次事件循环。
// - 开销：库只在建索引 / 检索时打开，空闲 30 秒自动关闭（定时器 unref，不拖住进程退出）；没有任何轮询与目录监听。
const fs = require('node:fs');
const path = require('node:path');
const { LIMITS, SKIP_DIRS, EXT_LABEL, extOf, isSupported, folderRoot, isInside, norm } = require('./policy');

const IDLE_CLOSE_MS = 30 * 1000;
const YIELD_EVERY = 3;
const CJK_RE = '\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff';
const TOKEN_RE = new RegExp(`([${CJK_RE}]+)|([A-Za-z0-9_]+(?:[.\\-][A-Za-z0-9_]+)*)`, 'g');

// 文本 → 空格分隔的 token 串（写入 FTS5，配合 unicode61 分词器）
function tokenizeForFts(text) {
  const out = [];
  for (const m of String(text || '').matchAll(TOKEN_RE)) {
    if (m[1]) {
      const s = m[1];
      if (s.length === 1) out.push(s);
      else for (let i = 0; i + 1 < s.length; i++) out.push(s.slice(i, i + 2));
    } else {
      out.push(m[2].toLowerCase());
    }
  }
  return out.join(' ');
}

// 查询 → FTS5 表达式：每个汉字串是一个短语（双字词必须相邻），英文词各自一个短语；先 AND，零命中再退到 OR
function queryTerms(query) {
  const phrases = [];
  const raw = [];
  for (const m of String(query || '').slice(0, 200).matchAll(TOKEN_RE)) {
    if (m[1]) {
      const s = m[1];
      raw.push(s);
      if (s.length === 1) phrases.push(`"${s}"*`);
      else {
        const grams = [];
        for (let i = 0; i + 1 < s.length; i++) grams.push(s.slice(i, i + 2));
        phrases.push(`"${grams.join(' ')}"`);
      }
    } else {
      raw.push(m[2].toLowerCase());
      phrases.push(`"${m[2].toLowerCase().replace(/"/g, '""')}"`);
    }
  }
  return { phrases: phrases.slice(0, 12), raw: raw.slice(0, 12) };
}

function makeSnippet(text, query, terms, width = 160) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const low = t.toLowerCase();
  let at = low.indexOf(String(query || '').trim().toLowerCase());
  if (at < 0) {
    for (const term of terms) { const i = low.indexOf(term.toLowerCase()); if (i >= 0 && (at < 0 || i < at)) at = i; }
  }
  if (at < 0) at = 0;
  const half = Math.floor(width / 2);
  const start = Math.max(0, Math.min(at - half, t.length - width));
  const end = Math.min(t.length, start + width);
  return (start > 0 ? '…' : '') + t.slice(start, end) + (end < t.length ? '…' : '');
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs(
  id INTEGER PRIMARY KEY, folder_id TEXT NOT NULL, rel TEXT NOT NULL, ext TEXT, title TEXT,
  size INTEGER, mtime REAL, chunks INTEGER DEFAULT 0, status TEXT, note TEXT, indexed_at INTEGER,
  UNIQUE(folder_id, rel));
CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL, idx INTEGER NOT NULL, locator TEXT, lead TEXT, text TEXT);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id, idx);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(body, title, tokenize='unicode61', content='', contentless_delete=1);
`;

class LocalDocsIndex {
  constructor({ dbFile, logger = console, idleMs = IDLE_CLOSE_MS, parse = null, yieldEvery = YIELD_EVERY, hubDataDir = '' } = {}) {
    this.dbFile = dbFile;
    this.hubDataDir = hubDataDir;
    this.logger = logger;
    this.idleMs = idleMs;
    this.parse = parse;   // 测试可注入
    this.yieldEvery = yieldEvery;
    this.db = null;
    this.timer = null;
    this.busy = 0;
    this.stats = { opens: 0, closes: 0 };
  }

  // ---------- 连接生命周期 ----------
  open() {
    if (this.db) return this.db;
    const { DatabaseSync } = require('node:sqlite');
    fs.mkdirSync(path.dirname(this.dbFile), { recursive: true });
    const db = new DatabaseSync(this.dbFile);
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-4000;');
    db.exec(SCHEMA);
    this.db = db;
    this.stats.opens += 1;
    return db;
  }

  isOpen() { return !!this.db; }

  closeDb() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.busy > 0) { this.scheduleIdleClose(); return false; }
    if (!this.db) return false;
    try { this.db.close(); } catch { /* 已关 */ }
    this.db = null;
    this.stats.closes += 1;
    return true;
  }

  // 每次检索或建索引结束后调用：空闲 30 秒关库，把 SQLite 页缓存还给系统
  scheduleIdleClose() {
    if (this.timer) clearTimeout(this.timer);
    const timer = setTimeout(() => { this.timer = null; this.closeDb(); }, this.idleMs);
    timer.unref?.();
    this.timer = timer;
  }

  async withDb(fn) {
    this.busy += 1;
    try { return await fn(this.open()); }
    finally { this.busy -= 1; this.scheduleIdleClose(); }
  }

  // ---------- 扫描 ----------
  // 列出一个资料夹里所有支持的文件（深度 ≤ 6，跳过依赖与构建目录，不跟随软链接 / Junction）
  walk(folder, budget) {
    const files = [];
    const large = [];
    let capped = false;
    // 资料夹本身被换成链接 / Junction、或真实位置越界：整个不扫（已有索引随之移出）
    let root;
    try { root = folderRoot(folder, { hubDataDir: this.hubDataDir }); }
    catch (error) { return { files, large, capped, unsafe: error.message }; }
    const rootNorm = norm(root);
    const visit = (dir, depth) => {
      if (depth > LIMITS.maxDepth || capped) return;
      let list;
      try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of list) {
        if (capped) return;
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          if (SKIP_DIRS.has(ent.name.toLowerCase()) || ent.name.startsWith('.')) continue;
          visit(full, depth + 1);
        } else if (ent.isFile() && isSupported(ent.name) && !ent.name.startsWith('~$')) {
          let st;
          try { st = fs.lstatSync(full); } catch { continue; }
          const rel = path.relative(root, full).split(path.sep).join('/');
          if (st.size > LIMITS.maxFileBytes) { large.push(rel); continue; }
          if (budget.left <= 0) { capped = true; return; }
          budget.left -= 1;
          files.push({ rel, full, size: st.size, mtime: st.mtimeMs, ext: extOf(ent.name), rootNorm });
        }
      }
    };
    visit(root, 1);
    return { files, large, capped, unsafe: '' };
  }

  // 增量同步：folders 为全部资料夹（含停用的）；只重解析新增或改动的文件，停用的资料夹保留索引但不扫描
  async sync(folders, { onProgress = null } = {}) {
    const parse = this.parse || require('./parsers').parseFile;
    return this.withDb(async db => {
      const started = Date.now();
      const keepIds = new Set(folders.map(f => f.id));
      // 已移除的资料夹：索引整个删掉
      for (const row of db.prepare('SELECT DISTINCT folder_id FROM docs').all()) {
        if (!keepIds.has(row.folder_id)) this.dropFolder(db, row.folder_id);
      }
      const budget = { left: LIMITS.maxFiles };
      // 先给停用但仍保留索引的资料夹记账，保证总数不超
      for (const f of folders) {
        if (f.enabled === false) budget.left -= Number(db.prepare('SELECT COUNT(*) n FROM docs WHERE folder_id=?').get(f.id).n) || 0;
      }
      const results = {};
      const insDoc = db.prepare('INSERT INTO docs(folder_id, rel, ext, title, size, mtime, chunks, status, note, indexed_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
      const insChunk = db.prepare('INSERT INTO chunks(doc_id, idx, locator, lead, text) VALUES(?,?,?,?,?)');
      const insFts = db.prepare('INSERT INTO fts(rowid, body, title) VALUES(?,?,?)');
      for (const folder of folders) {
        if (folder.enabled === false) continue;
        const { files, large, capped, unsafe } = this.walk(folder, budget);
        const known = new Map(db.prepare('SELECT id, rel, size, mtime FROM docs WHERE folder_id=?').all(folder.id).map(r => [r.rel, r]));
        const seen = new Set(files.map(f => f.rel));
        let removed = 0;
        for (const [rel, row] of known) if (!seen.has(rel)) { this.dropDoc(db, row.id); removed += 1; }
        const todo = files.filter(f => { const k = known.get(f.rel); return !k || k.size !== f.size || Math.abs(k.mtime - f.mtime) > 1; });
        const failed = [];
        let n = 0;
        {
          for (const f of todo) {
            const k = known.get(f.rel);
            if (k) this.dropDoc(db, k.id);
            let parsed = null;
            let status = 'ok';
            let note = '';
            try {
              // 扫描和解析之间会让出事件循环：读盘前再核一次真实路径仍在资料夹里（防中途被换成链接）
              let real;
              try { real = fs.realpathSync.native(f.full); } catch { throw new Error('文件已不存在'); }
              if (!isInside(norm(real), f.rootNorm) || fs.lstatSync(f.full).isSymbolicLink()) throw new Error('文件的真实位置不在资料夹里，已跳过');
              parsed = parse(f.full);
              if (parsed.meta?.scannedPdf) { status = 'scanned'; note = parsed.meta.note; }
              else if (parsed.meta?.encrypted) { status = 'encrypted'; note = parsed.meta.note; }
              else if (!parsed.chunks.length) { status = 'empty'; note = '没有可检索的文字'; }
            } catch (error) {
              status = 'error';
              note = String(error?.message || error).slice(0, 160);
              failed.push({ rel: f.rel, note });
            }
            const title = path.basename(f.rel);
            const chunks = parsed?.chunks || [];
            db.exec('BEGIN');
            try {
              const docId = Number(insDoc.run(folder.id, f.rel, f.ext, title, f.size, f.mtime, chunks.length, status, note, Date.now()).lastInsertRowid);
              const titleTokens = tokenizeForFts(title.replace(/\.[^.]+$/, '') + ' ' + f.rel);
              chunks.forEach((c, i) => {
                const cid = Number(insChunk.run(docId, i, c.locator, c.lead || '', c.text).lastInsertRowid);
                insFts.run(cid, tokenizeForFts((c.lead || '') + '\n' + c.text), i === 0 ? titleTokens : '');
              });
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              failed.push({ rel: f.rel, note: String(error?.message || error).slice(0, 160) });
            }
            parsed = null;
            n += 1;
            if (onProgress) { try { onProgress({ folderId: folder.id, done: n, total: todo.length, current: f.rel }); } catch { /* 进度回调失败不影响索引 */ } }
            if (n % this.yieldEvery === 0) await new Promise(r => setImmediate(r));
          }
        }
        results[folder.id] = { ...this.folderStats(db, folder.id), skippedLarge: large.slice(0, 20), skippedLargeCount: large.length, capped, unsafe, failed: failed.slice(0, 20), changed: todo.length, removed };
      }
      return { folders: results, tookMs: Date.now() - started };
    });
  }

  folderStats(db, folderId) {
    const byExt = {};
    let docs = 0;
    for (const r of db.prepare("SELECT ext, COUNT(*) n FROM docs WHERE folder_id=? AND status='ok' GROUP BY ext").all(folderId)) {
      const label = EXT_LABEL[r.ext] || r.ext;
      byExt[label] = (byExt[label] || 0) + Number(r.n);
      docs += Number(r.n);
    }
    const other = db.prepare("SELECT status, COUNT(*) n FROM docs WHERE folder_id=? AND status!='ok' GROUP BY status").all(folderId);
    const unreadable = Object.fromEntries(other.map(r => [r.status, Number(r.n)]));
    return { docs, byExt, unreadable };
  }

  dropDoc(db, docId) {
    db.prepare('DELETE FROM fts WHERE rowid IN (SELECT id FROM chunks WHERE doc_id=?)').run(docId);
    db.prepare('DELETE FROM chunks WHERE doc_id=?').run(docId);
    db.prepare('DELETE FROM docs WHERE id=?').run(docId);
  }

  dropFolder(db, folderId) {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM fts WHERE rowid IN (SELECT c.id FROM chunks c JOIN docs d ON d.id=c.doc_id WHERE d.folder_id=?)').run(folderId);
      db.prepare('DELETE FROM chunks WHERE doc_id IN (SELECT id FROM docs WHERE folder_id=?)').run(folderId);
      db.prepare('DELETE FROM docs WHERE folder_id=?').run(folderId);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  async removeFolder(folderId) {
    if (!fs.existsSync(this.dbFile)) return;
    await this.withDb(async db => this.dropFolder(db, folderId));
  }

  // ---------- 检索 ----------
  async search({ query, folderIds, ext = '', limit = LIMITS.searchDefault } = {}) {
    const started = process.hrtime.bigint();
    const { phrases, raw } = queryTerms(query);
    const lim = Math.max(1, Math.min(LIMITS.searchMax, Number(limit) || LIMITS.searchDefault));
    if (!phrases.length || !folderIds.length || !fs.existsSync(this.dbFile)) return { hits: [], terms: raw, tookMs: 0 };
    const exts = normalizeExtFilter(ext);
    return this.withDb(async db => {
      const where = [`d.folder_id IN (${folderIds.map(() => '?').join(',')})`];
      const params = [...folderIds];
      if (exts.length) { where.push(`d.ext IN (${exts.map(() => '?').join(',')})`); params.push(...exts); }
      // 先在全文表里一次算完 BM25（MATERIALIZED），再连表过滤资料夹与格式：
      // 否则 SQLite 会按资料夹逐行回查全文表，1000 份文档要多花几十毫秒（实测 57–110 ms → 约 1 ms）
      const sql = `WITH m AS MATERIALIZED (SELECT rowid id, bm25(fts, 1.0, 2.0) score FROM fts WHERE fts MATCH ?)
        SELECT c.id cid, c.doc_id, c.idx, c.locator, c.lead, c.text, d.folder_id, d.rel, d.ext, d.title, d.mtime, m.score score
        FROM m JOIN chunks c ON c.id = m.id JOIN docs d ON d.id = c.doc_id
        WHERE ${where.join(' AND ')} ORDER BY m.score LIMIT ?`;
      const stmt = db.prepare(sql);
      const run = expr => { try { return stmt.all(expr, ...params, lim * 4); } catch { return []; } };
      let rows = run(phrases.join(' AND '));
      if (!rows.length && phrases.length > 1) rows = run(phrases.join(' OR '));
      const q = String(query || '').trim().toLowerCase();
      const scored = rows.map(r => {
        const body = (r.text || '').toLowerCase();
        let rank = -Number(r.score) || 0;
        // 正文完整命中短语额外提权，压过「只有文件名命中」的块；各词在正文出现再小幅加分
        if (q && body.includes(q)) rank = rank * 2 + 3;
        rank += raw.filter(t => body.includes(t.toLowerCase())).length * 0.5;
        return { r, rank };
      }).sort((a, b) => b.rank - a.rank);
      const perDoc = new Map();
      const hits = [];
      for (const { r, rank } of scored) {
        const n = perDoc.get(r.doc_id) || 0;
        if (n >= 3) continue;
        perDoc.set(r.doc_id, n + 1);
        hits.push({
          docId: Number(r.doc_id), chunkIndex: Number(r.idx), folderId: r.folder_id, relativePath: r.rel, title: r.title,
          ext: r.ext, locator: r.locator, snippet: makeSnippet((r.lead ? r.lead + ' ' : '') + r.text, query, raw), mtime: Number(r.mtime) || 0,
          score: Math.round(rank * 1000) / 1000,
        });
        if (hits.length >= lim) break;
      }
      return { hits, terms: raw, tookMs: Number(process.hrtime.bigint() - started) / 1e6 };
    });
  }

  async getDoc({ docId, folderId, relativePath }) {
    if (!fs.existsSync(this.dbFile)) return null;
    return this.withDb(async db => (docId != null
      ? db.prepare('SELECT * FROM docs WHERE id=?').get(Number(docId))
      : db.prepare('SELECT * FROM docs WHERE folder_id=? AND rel=?').get(String(folderId || ''), String(relativePath || '').replace(/\\/g, '/'))) || null);
  }

  async readChunks(docId, { chunkIndex = 0, maxChars = LIMITS.readMaxChars } = {}) {
    const cap = Math.max(200, Math.min(LIMITS.readMaxChars, Number(maxChars) || LIMITS.readMaxChars));
    return this.withDb(async db => {
      const rows = db.prepare('SELECT idx, locator, text FROM chunks WHERE doc_id=? AND idx>=? ORDER BY idx LIMIT 200').all(Number(docId), Math.max(0, Number(chunkIndex) || 0));
      const total = Number(db.prepare('SELECT COUNT(*) n FROM chunks WHERE doc_id=?').get(Number(docId)).n) || 0;
      let out = '';
      let next = null;
      for (const r of rows) {
        const piece = `【${r.locator}】\n${r.text}\n\n`;
        if (out && out.length + piece.length > cap) { next = Number(r.idx); break; }
        out += piece.length > cap ? piece.slice(0, cap) : piece;
      }
      if (next === null && rows.length && Number(rows[rows.length - 1].idx) + 1 < total) next = Number(rows[rows.length - 1].idx) + 1;
      return { text: out.trim(), chunkIndex: Number(chunkIndex) || 0, nextChunkIndex: next, totalChunks: total };
    });
  }
}

function normalizeExtFilter(ext) {
  const list = (Array.isArray(ext) ? ext : String(ext || '').split(/[,\s]+/)).map(x => String(x || '').trim().toLowerCase()).filter(Boolean);
  const out = new Set();
  for (const x of list) {
    const byLabel = Object.entries(EXT_LABEL).filter(([, label]) => label.toLowerCase() === x).map(([e]) => e);
    if (byLabel.length) byLabel.forEach(e => out.add(e));
    else out.add(x.startsWith('.') ? x : '.' + x);
  }
  return [...out];
}

module.exports = { LocalDocsIndex, tokenizeForFts, queryTerms, makeSnippet, IDLE_CLOSE_MS };
