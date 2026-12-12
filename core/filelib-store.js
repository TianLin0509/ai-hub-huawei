'use strict';
// 文件库的表与查询（2026-12-11）。表放在会话搜索的同一个 SQLite 里，由同一个搜索子进程读写：
//   files      每个文件一行（路径、文件名、类型、版本数、最近操作时间、固定、打开次数）
//   file_ops   每次 Agent 改动一行（哪个来源、哪个会话、新建还是修改、什么时候）
//   files_fts  路径的 trigram 全文索引（≥3 字的片段）
//   files_cjk  路径里中文的一元 + 二元词元（1~2 个汉字的查询）
// 只存路径与元数据，不读文件内容。版本数与最近时间由触发器维护，翻页只读 files 一张表。
const path = require('node:path');
const { cjkAuxTokens, isCjkAuxTerm } = require('./session-search-index.js');
const { normalize, termsFor } = require('./session-search-ranking.js');
const { FILE_KINDS, fileKindForPath, pathKey } = require('./filelib-extract.js');

// 解析规则每变一次加 1：旧来源的 files_v 小于它时，下一次刷新会补解析一遍文件操作。
// 2 = 收录脚本生成的文件（命令文本与命令输出里的办公/图片类绝对路径，op = 'script'）（2026-12-12）。
const FILES_VERSION = 2;
// 一次文件操作的来源：Agent 新建、修改，或脚本生成（命令里提到的办公/图片类文件）。
const opValue = op => (op === 'create' || op === 'script' ? op : 'modify');
const MAX_PAGE_SIZE = 50;
const FUZZY_BELOW = 20;
const FUZZY_LIMIT = 200;
// 模糊匹配的候选上限：SQL 先用 GLOB 筛出「按顺序含查询每个字符」的文件名（与下面 JS 的判定同一必要条件，不丢召回），
// 再按最近时间取前这么多行进 JS 算跨度。5 万文件时通常只剩几十到几百行。
const FUZZY_SCAN_LIMIT = 3000;
const FUZZY_MAX_CHARS = 64;
// GLOB 的元字符按字面匹配：* ? [ 包进方括号。
const globLiteral = ch => (ch === '*' || ch === '?' || ch === '[' ? `[${ch}]` : ch);
const quote = value => `"${String(value).replace(/"/g, '""')}"`;
// 文件名按词切开（2026-12-12）：这些分隔符换成空格、开头补一个空格，存成 name_tok。
// 「查询词按词边界命中」= instr(name_tok, ' ' + 同样切过的查询词) > 0，查询时不做 replace。
// 旧行开库时用同一组字符的嵌套 replace 一次补齐，所以这里只做逐字替换、不合并连续分隔符。
const TOK_SEPARATORS = ['-', '_', '.', '(', ')', '[', ']', '/', '+', ','];
const TOK_SEPARATOR_RE = /[-_.()[\]/+,]/g;
const tokText = value => ` ${String(value || '').replace(TOK_SEPARATOR_RE, ' ')}`;
const TOK_FILL_SQL = `' ' || ${TOK_SEPARATORS.reduce((sql, ch) => `replace(${sql}, '${ch}', ' ')`, 'name_norm')}`;
// 模糊匹配算跨度时忽略的分隔符（查 msg43 能对上 m5-msg-43）。
const FUZZY_SKIP_RE = /[-_.()[\]/+,\s]/g;
const FUZZY_SKIP_CHAR = /^[-_.()[\]/+,\s]$/;

function columnExists(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);
}

function ensureFilelibSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      id INTEGER PRIMARY KEY,
      path_key TEXT NOT NULL UNIQUE,
      path TEXT NOT NULL,
      name TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      name_tok TEXT NOT NULL DEFAULT '',
      norm TEXT NOT NULL,
      ext TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'other',
      versions INTEGER NOT NULL DEFAULT 0,
      last_ts INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER NOT NULL DEFAULT 0,
      open_count INTEGER NOT NULL DEFAULT 0,
      last_open_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_files_recent ON files(last_ts DESC);
    CREATE TABLE IF NOT EXISTS file_ops (
      id INTEGER PRIMARY KEY,
      source_key TEXT NOT NULL,
      file_id INTEGER NOT NULL,
      op_key TEXT NOT NULL,
      session_key TEXT NOT NULL,
      hub_session_id TEXT,
      session_title TEXT,
      provider TEXT,
      agent_label TEXT,
      op TEXT NOT NULL,
      tool TEXT,
      ts INTEGER NOT NULL DEFAULT 0,
      UNIQUE(source_key, op_key)
    );
    CREATE INDEX IF NOT EXISTS idx_file_ops_file ON file_ops(file_id, ts);
    CREATE INDEX IF NOT EXISTS idx_file_ops_session ON file_ops(session_key, file_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(norm, content='', contentless_delete=1, tokenize='trigram');
    CREATE VIRTUAL TABLE IF NOT EXISTS files_cjk USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 0');
    CREATE TRIGGER IF NOT EXISTS file_ops_ai AFTER INSERT ON file_ops BEGIN
      UPDATE files SET versions = versions + 1, last_ts = MAX(last_ts, new.ts) WHERE id = new.file_id;
    END;
    CREATE TRIGGER IF NOT EXISTS file_ops_ad AFTER DELETE ON file_ops BEGIN
      UPDATE files SET versions = MAX(0, versions - 1),
        last_ts = COALESCE((SELECT MAX(ts) FROM file_ops WHERE file_id = old.file_id), 0)
      WHERE id = old.file_id;
    END;
  `);
  // 没有会话搜索来源行的文件来源（ACP 历史库）：各自的签名记在这里，签名没变就不再读。
  db.exec('CREATE TABLE IF NOT EXISTS filelib_sources (key TEXT PRIMARY KEY, signature TEXT NOT NULL, files_v INTEGER NOT NULL DEFAULT 0)');
  // 旧库的 sources 表没有这一列：就地加上（默认 0 = 还没解析过文件操作），不重建索引。
  // 查询连接和后台写线程各开一次库，可能同时走到这里：另一边先加上了就算成功。
  if (!columnExists(db, 'sources', 'files_v')) {
    try { db.exec('ALTER TABLE sources ADD COLUMN files_v INTEGER NOT NULL DEFAULT 0'); }
    catch (error) { if (!/duplicate column/i.test(String(error && error.message))) throw error; }
  }
  // 2026-12-12 加的 name_tok：旧库就地补列，旧行一条 UPDATE 补齐（只在还有没补的行时做）。
  // 补齐失败（另一个连接正在写）不影响开库：这些行只是暂时拿不到词边界加分，下次开库再补。
  if (!columnExists(db, 'files', 'name_tok')) {
    try { db.exec("ALTER TABLE files ADD COLUMN name_tok TEXT NOT NULL DEFAULT ''"); }
    catch (error) { if (!/duplicate column/i.test(String(error && error.message))) throw error; }
  }
  try {
    if (db.prepare("SELECT 1 FROM files WHERE name_tok = '' LIMIT 1").get()) db.exec(`UPDATE files SET name_tok = ${TOK_FILL_SQL} WHERE name_tok = ''`);
  } catch (error) {
    console.warn('[filelib] name_tok backfill deferred:', error && error.message);
  }
}

// 路径里的 \ 与 / 一视同仁：索引存 /，查询也换成 /。
function queryTerms(q) {
  return termsFor(String(q || '').replace(/[\\/]+/g, '/')).slice(0, 8);
}

function normalizedPathText(filePath) {
  return normalize(String(filePath || '').replace(/[\\/]+/g, '/'));
}

class FilelibStore {
  constructor(db) {
    this.db = db;
    this.statements = new Map();
  }

  _stmt(sql) {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }

  /** 文件字典里取（或新建）一行，新建时同时写两张全文表。返回 id。 */
  upsertFile(filePath, key = pathKey(filePath)) {
    const found = this._stmt('SELECT id FROM files WHERE path_key = ?').get(key);
    if (found) return Number(found.id);
    const name = path.basename(filePath) || filePath;
    const { ext, kind } = fileKindForPath(filePath);
    const norm = normalizedPathText(filePath);
    const nameNorm = normalize(name);
    const inserted = this._stmt(`INSERT INTO files(path_key, path, name, name_norm, name_tok, norm, ext, kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(key, filePath, name, nameNorm, tokText(nameNorm), norm, ext, kind);
    const id = Number(inserted.lastInsertRowid);
    this._stmt('INSERT INTO files_fts(rowid, norm) VALUES (?, ?)').run(id, norm);
    const tokens = cjkAuxTokens(filePath);
    if (tokens) this._stmt('INSERT INTO files_cjk(rowid, tokens) VALUES (?, ?)').run(id, tokens);
    return id;
  }

  /**
   * 把一个来源的文件操作对齐到 ops：只删多出来的、只插新增的，没变的不动（活跃会话每 10 秒
   * 重解析一次，整删整插会让触发器反复重算）。调用方负责事务。
   * meta: { sessionKey, hubSessionId, sessionTitle, provider, agentLabel }
   */
  replaceSourceOps(sourceKey, meta = {}, ops = []) {
    const key = String(sourceKey || '');
    if (!key) return { inserted: 0, deleted: 0 };
    const desired = new Map();
    for (const op of ops || []) if (op && op.opKey && !desired.has(op.opKey)) desired.set(op.opKey, op);
    const sessionKey = String(meta.sessionKey || key);
    const values = [sessionKey, meta.hubSessionId || null, meta.sessionTitle || null, meta.provider || null, meta.agentLabel || null];
    let inserted = 0;
    let deleted = 0;
    const kept = new Set();
    for (const row of this._stmt('SELECT id, op_key, session_key, hub_session_id, session_title, provider, agent_label FROM file_ops WHERE source_key = ?').all(key)) {
      if (!desired.has(row.op_key) || kept.has(row.op_key)) {
        this._stmt('DELETE FROM file_ops WHERE id = ?').run(row.id);
        deleted += 1;
        continue;
      }
      kept.add(row.op_key);
      const current = [row.session_key, row.hub_session_id || null, row.session_title || null, row.provider || null, row.agent_label || null];
      if (current.some((value, index) => value !== values[index])) {
        this._stmt('UPDATE file_ops SET session_key = ?, hub_session_id = ?, session_title = ?, provider = ?, agent_label = ? WHERE id = ?').run(...values, row.id);
      }
    }
    for (const [opKey, op] of desired) {
      if (kept.has(opKey)) continue;
      const fileId = this.upsertFile(op.path, op.pathKey);
      this._stmt(`INSERT OR IGNORE INTO file_ops(source_key, file_id, op_key, session_key, hub_session_id, session_title, provider, agent_label, op, tool, ts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(key, fileId, opKey, ...values, opValue(op.op), op.tool || null, Number(op.ts) || 0);
      inserted += 1;
    }
    return { inserted, deleted };
  }

  /**
   * 来源被清理后留下的文件操作（来源既不在 sources 也不在 filelib_sources 里），
   * 以及因此再也没有操作、也没被固定或打开过的文件行（连同两张全文表里的词元）。
   */
  pruneOrphanOps() {
    const ops = Number(this._stmt(`DELETE FROM file_ops WHERE source_key NOT IN (SELECT key FROM sources)
      AND source_key NOT IN (SELECT key FROM filelib_sources)`).run().changes) || 0;
    let files = 0;
    if (ops) {
      for (const row of this._stmt('SELECT id FROM files WHERE versions = 0 AND pinned = 0 AND open_count = 0').all()) {
        this._stmt('DELETE FROM files_fts WHERE rowid = ?').run(row.id);
        this._stmt('DELETE FROM files_cjk WHERE rowid = ?').run(row.id);
        this._stmt('DELETE FROM files WHERE id = ?').run(row.id);
        files += 1;
      }
    }
    return { ops, files };
  }

  /** ACP 历史库这类自带签名的文件来源。 */
  fileSourceStates() {
    return new Map(this._stmt('SELECT key, signature, files_v FROM filelib_sources').all()
      .map(row => [row.key, { signature: row.signature, filesVersion: Number(row.files_v) || 0 }]));
  }

  setFileSource(key, signature, version = FILES_VERSION) {
    this._stmt(`INSERT INTO filelib_sources(key, signature, files_v) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET signature = excluded.signature, files_v = excluded.files_v`).run(String(key), String(signature || ''), version);
  }

  removeFileSources(keys) {
    let removed = 0;
    for (const key of keys || []) removed += Number(this._stmt('DELETE FROM filelib_sources WHERE key = ?').run(String(key)).changes) || 0;
    return removed;
  }

  /** 用户自己留下的东西（固定、打开次数）：另存一份小文件，索引库被删或损坏重建后能找回。 */
  userState() {
    return this._stmt('SELECT path, pinned, pinned_at, open_count, last_open_at FROM files WHERE pinned = 1 OR open_count > 0 ORDER BY id').all()
      .map(row => ({ path: row.path, pinned: Number(row.pinned) === 1, pinnedAt: Number(row.pinned_at) || 0,
        openCount: Number(row.open_count) || 0, lastOpenAt: Number(row.last_open_at) || 0 }));
  }

  hasUserState() {
    return !!this._stmt('SELECT 1 FROM files WHERE pinned = 1 OR open_count > 0 LIMIT 1').get();
  }

  restoreUserState(rows) {
    let restored = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      let resolved;
      try { resolved = checkedPath(row && row.path); } catch { continue; }
      const id = this.upsertFile(resolved);
      this._stmt(`UPDATE files SET pinned = MAX(pinned, ?), pinned_at = MAX(pinned_at, ?),
        open_count = MAX(open_count, ?), last_open_at = MAX(last_open_at, ?) WHERE id = ?`)
        .run(row.pinned ? 1 : 0, Number(row.pinnedAt) || 0, Math.max(0, Math.floor(Number(row.openCount) || 0)), Number(row.lastOpenAt) || 0, id);
      restored += 1;
    }
    return restored;
  }

  countVisible() {
    return Number(this._stmt('SELECT count(*) AS c FROM files WHERE versions > 0 OR pinned = 1').get().c) || 0;
  }

  setPinned(filePath, pinned, now = Date.now()) {
    const resolved = checkedPath(filePath);
    const id = this.upsertFile(resolved);
    this._stmt('UPDATE files SET pinned = ?, pinned_at = ? WHERE id = ?').run(pinned ? 1 : 0, pinned ? now : 0, id);
    return { path: resolved, pinned: !!pinned };
  }

  recordOpen(filePath, now = Date.now()) {
    const resolved = checkedPath(filePath);
    const id = this.upsertFile(resolved);
    this._stmt('UPDATE files SET open_count = open_count + 1, last_open_at = ? WHERE id = ?').run(now, id);
    return Number(this._stmt('SELECT open_count FROM files WHERE id = ?').get(id).open_count) || 0;
  }

  history(filePath, limit = 200) {
    const key = pathKey(checkedPath(filePath));
    return this._stmt(`SELECT o.ts, o.op, o.session_key, o.hub_session_id, o.provider, o.agent_label,
        COALESCE(s.title, o.session_title) AS title
      FROM file_ops o JOIN files f ON f.id = o.file_id LEFT JOIN sessions s ON s.key = o.session_key
      WHERE f.path_key = ? ORDER BY o.ts DESC, o.id DESC LIMIT ?`).all(key, Math.max(1, Math.min(500, Number(limit) || 200)))
      .map(row => ({
        ts: Number(row.ts) || 0, op: opValue(row.op),
        sessionKey: row.session_key, sessionTitle: row.title || '未命名会话',
        agentLabel: row.agent_label || '', provider: row.provider || 'unknown', hubSessionId: row.hub_session_id || null,
      }));
  }

  /** 每个查询词一个条件：≥3 字走 trigram，1~2 个汉字走二元表，其余短词顺序比对（文件表很小）。 */
  _termConditions(terms) {
    const where = [];
    const args = [];
    for (const term of terms) {
      if (isCjkAuxTerm(term)) { where.push('f.id IN (SELECT rowid FROM files_cjk WHERE files_cjk MATCH ?)'); args.push(quote(term)); }
      else if (Array.from(term).length >= 3) { where.push('f.id IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?)'); args.push(quote(term)); }
      else { where.push('instr(f.norm, ?) > 0'); args.push(term); }
    }
    return { where, args };
  }

  // 相关度（分数越小越前）：每个查询词——文件名里按词边界命中 0、文件名里词中间命中 1、不在文件名里 2；
  // 文件名以第一个词开头再 −0（否则 +1）；打开过或固定过的 −1。同分按最近时间。
  // 词边界：开头或前面是 - _ . ( ) [ ] / + , 空格（name_tok 入库时已切好，查询时不做 replace）。
  _scoreSql(terms) {
    if (!terms.length) return { sql: '0', args: [] };
    const parts = terms.map(() => '(CASE WHEN instr(f.name_tok, ?) > 0 THEN 0 WHEN instr(f.name_norm, ?) > 0 THEN 1 ELSE 2 END)');
    const args = terms.flatMap(term => [tokText(term), term]);
    return {
      sql: `(${parts.join(' + ')} + CASE WHEN instr(f.name_norm, ?) = 1 THEN 0 ELSE 1 END - CASE WHEN f.open_count > 0 OR f.pinned = 1 THEN 1 ELSE 0 END)`,
      args: [...args, terms[0]],
    };
  }

  // 拼写不全（少打几个字母、少了分隔符）：文件名里按顺序出现查询的每个字符，且跨度不太散。
  _fuzzyIds(compact, baseWhere, baseArgs, exclude) {
    const chars = Array.from(compact);
    if (chars.length < 3) return []; // 两个字母的「按顺序出现」几乎处处成立，只会添乱
    if (chars.length > FUZZY_MAX_CHARS) return [];
    // 预筛：name_norm GLOB '*u*n*i*s*r*c*h*' 就是「按顺序出现每个字符」，在 SQLite 里判定，不把整表读进 JS。
    const pattern = `*${chars.map(globLiteral).join('*')}*`;
    const rows = this._stmt(`SELECT f.id, f.name_norm, MAX(f.last_ts, f.pinned_at) AS sort_ts FROM files f
      WHERE ${[...baseWhere, 'f.name_norm GLOB ?'].join(' AND ')} ORDER BY sort_ts DESC LIMIT ?`).all(...baseArgs, pattern, FUZZY_SCAN_LIMIT);
    const hits = [];
    for (const row of rows) {
      if (exclude.has(Number(row.id))) continue;
      const span = shortestSpan(String(row.name_norm || ''), chars);
      if (span < 0 || span > chars.length * 3 + 4) continue;
      hits.push({ id: Number(row.id), gap: span - chars.length, ts: Number(row.sort_ts) || 0 });
    }
    hits.sort((a, b) => a.gap - b.gap || b.ts - a.ts);
    return hits.slice(0, FUZZY_LIMIT).map(hit => hit.id);
  }

  list(request = {}) {
    const pageSize = Math.max(1, Math.min(MAX_PAGE_SIZE, Math.floor(Number(request.pageSize) || 10)));
    const page = Math.max(1, Math.floor(Number(request.page) || 1));
    const kind = FILE_KINDS.includes(request.kind) ? request.kind : 'all';
    const sessionKey = typeof request.sessionKey === 'string' && request.sessionKey ? request.sessionKey : null;
    const frequent = request.sort === 'frequent';
    if (String(request.q || '').length > 256) throw new Error('搜索内容过长（最多 256 个字符）');
    const terms = queryTerms(request.q);
    const base = ['(f.versions > 0 OR f.pinned = 1)'];
    const baseArgs = [];
    if (request.pinnedOnly === true) base.push('f.pinned = 1');
    if (frequent) base.push('(f.open_count > 0 OR f.pinned = 1)');
    let textWhere = [];
    let textArgs = [];
    let orderIds = null;
    let fuzzy = false;
    if (terms.length) {
      const cond = this._termConditions(terms);
      const strictWhere = [...base, ...cond.where];
      const strictArgs = [...baseArgs, ...cond.args];
      const strictCount = Number(this._stmt(`SELECT count(*) AS c FROM files f WHERE ${strictWhere.join(' AND ')}`).get(...strictArgs).c) || 0;
      if (strictCount >= FUZZY_BELOW) { textWhere = cond.where; textArgs = cond.args; }
      else {
        const score = this._scoreSql(terms);
        const strictIds = this._stmt(`SELECT f.id FROM files f WHERE ${strictWhere.join(' AND ')} ORDER BY ${score.sql}, MAX(f.last_ts, f.pinned_at) DESC`)
          .all(...strictArgs, ...score.args).map(row => Number(row.id));
        const fuzzyIds = this._fuzzyIds(terms.join(''), base, baseArgs, new Set(strictIds));
        fuzzy = fuzzyIds.length > 0;
        orderIds = [...strictIds, ...fuzzyIds];
        textWhere = ['f.id IN (SELECT value FROM json_each(?))'];
        textArgs = [JSON.stringify(orderIds)];
      }
    }
    const kindWhere = kind === 'all' ? [] : ['f.kind = ?'];
    const kindArgs = kind === 'all' ? [] : [kind];
    const sessionWhere = sessionKey ? ['f.id IN (SELECT file_id FROM file_ops WHERE session_key = ?)'] : [];
    const sessionArgs = sessionKey ? [sessionKey] : [];
    const where = [...base, ...textWhere, ...kindWhere, ...sessionWhere];
    const args = [...baseArgs, ...textArgs, ...kindArgs, ...sessionArgs];
    const total = Number(this._stmt(`SELECT count(*) AS c FROM files f WHERE ${where.join(' AND ')}`).get(...args).c) || 0;
    let order;
    let orderArgs = [];
    if (orderIds) { order = '(SELECT CAST(key AS INTEGER) FROM json_each(?) WHERE value = f.id)'; orderArgs = [JSON.stringify(orderIds)]; }
    else if (frequent) order = 'f.pinned DESC, f.open_count DESC, MAX(f.last_ts, f.pinned_at, f.last_open_at) DESC';
    else if (terms.length) { const score = this._scoreSql(terms); order = `${score.sql}, MAX(f.last_ts, f.pinned_at) DESC`; orderArgs = score.args; }
    else order = 'MAX(f.last_ts, f.pinned_at) DESC, f.id DESC';
    const rows = this._stmt(`SELECT f.* FROM files f WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...args, ...orderArgs, pageSize, (page - 1) * pageSize);
    const items = rows.map(row => this._item(row, sessionKey));
    // 统一搜索的文件组、常用条、翻页（筛选没变）用不上分面：includeFacets:false 省掉两次全库聚合（会话分面要 JOIN file_ops）。
    if (request.includeFacets === false) return { ok: true, items, total, page, pageSize, fuzzy, facets: null };
    // 分面：类型计数不受类型筛选影响；会话列表不受会话筛选影响。
    const kindRows = this._stmt(`SELECT f.kind AS kind, count(*) AS c FROM files f WHERE ${[...base, ...textWhere, ...sessionWhere].join(' AND ')} GROUP BY f.kind`)
      .all(...baseArgs, ...textArgs, ...sessionArgs);
    const kinds = Object.fromEntries(['all', ...FILE_KINDS].map(name => [name, 0]));
    for (const row of kindRows) { kinds[row.kind] = (kinds[row.kind] || 0) + Number(row.c); kinds.all += Number(row.c); }
    const sessions = this._stmt(`SELECT o.session_key AS key, COUNT(DISTINCT o.file_id) AS c, MAX(o.ts) AS ts,
        COALESCE((SELECT title FROM sessions s WHERE s.key = o.session_key), MAX(o.session_title)) AS title
      FROM file_ops o JOIN files f ON f.id = o.file_id WHERE ${[...base, ...textWhere, ...kindWhere].join(' AND ')}
      GROUP BY o.session_key ORDER BY ts DESC LIMIT 30`).all(...baseArgs, ...textArgs, ...kindArgs)
      .map(row => ({ key: row.key, title: row.title || '未命名会话', count: Number(row.c) || 0 }));
    return { ok: true, items, total, page, pageSize, fuzzy, facets: { kinds, sessions } };
  }

  _item(row, sessionKey) {
    const last = (sessionKey
      ? this._stmt(`SELECT o.*, s.title AS live_title, s.model AS model FROM file_ops o LEFT JOIN sessions s ON s.key = o.session_key
          WHERE o.file_id = ? AND o.session_key = ? ORDER BY o.ts DESC, o.id DESC LIMIT 1`).get(row.id, sessionKey)
      : this._stmt(`SELECT o.*, s.title AS live_title, s.model AS model FROM file_ops o LEFT JOIN sessions s ON s.key = o.session_key
          WHERE o.file_id = ? ORDER BY o.ts DESC, o.id DESC LIMIT 1`).get(row.id)) || null;
    return {
      path: row.path,
      name: row.name,
      ext: row.ext || '',
      kind: row.kind || 'other',
      sizeBytes: null,
      exists: true,
      sessionKey: last ? last.session_key : null,
      sessionTitle: last ? (last.live_title || last.session_title || '未命名会话') : '',
      hubSessionId: last ? last.hub_session_id || null : null,
      provider: last ? last.provider || 'unknown' : 'pinned',
      agentLabel: last ? last.agent_label || '' : '',
      op: opValue(last && last.op),
      ts: Number(row.last_ts) || Number(row.pinned_at) || 0,
      versions: Number(row.versions) || 0,
      pinned: Number(row.pinned) === 1,
      openCount: Number(row.open_count) || 0,
    };
  }
}

// 按顺序含 chars 的最短窗口长度（找不到返回 -1）。文件名里的分隔符先去掉：查 msg43 时
// m5-msg-43 算 0 个缺字。首字符每处出现都试一次，取最短（只从第一处起算会把名次给错）。
function shortestSpan(name, chars) {
  // 查询里本身带分隔符的（report-plan）也去掉再比，两边口径一致。
  const want = chars.filter(ch => !FUZZY_SKIP_CHAR.test(ch));
  const text = Array.from(name.replace(FUZZY_SKIP_RE, ''));
  if (!want.length) return -1;
  let best = -1;
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== want[0]) continue;
    let at = start;
    let k = 1;
    for (; k < want.length; k += 1) {
      at = text.indexOf(want[k], at + 1);
      if (at < 0) break;
    }
    if (k < want.length) break; // 从这里起凑不齐，更靠后的起点也凑不齐
    const span = at - start + 1;
    if (best < 0 || span < best) best = span;
    if (best === want.length) break;
  }
  return best < 0 ? -1 : best + (chars.length - want.length);
}

function checkedPath(filePath) {
  const value = String(filePath || '').trim();
  if (!value || value.length > 1000 || !path.isAbsolute(value)) throw new Error('请提供文件的完整路径');
  return path.normalize(value);
}

module.exports = { FILES_VERSION, FilelibStore, ensureFilelibSchema, checkedPath, normalizedPathText, queryTerms };
