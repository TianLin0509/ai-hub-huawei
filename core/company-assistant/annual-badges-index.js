'use strict';
// 年度徽章本机 SQLite FTS5 全文索引引擎（RB-1）：
// - 基于 Node 内置 node:sqlite（DatabaseSync），按账号哈希 + 年份隔离存储 index.sqlite；
// - 增量同步私聊 + 活跃群聊（自动合并归档与客户端导入记录，跳过未改动会话）；
// - 毫秒级 FTS5 检索（支持中文 bigram + 英文词 + 范围/月份/同事/群聊过滤），取代 60+ 次顺序扫 JSONL；
// - 支持按 convKey + anchorAt 安全读取前后 N 条原始聊天上下文（防路径穿越、严格核对忽略名单与凭据打码）；
// - 若运行环境缺少 node:sqlite，isSupported() 返回 false，由调用方优雅降级回旧扫描路径。

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const AB = require('./annual-badges');
const { sameAccount, sameStrict, valid } = require('../self-distill/self-ids');
const { cleanSeedName } = require('./identity');
const { isAutoReply } = require('../avatar/rules');
const welinkAcc = require('./welink-account');
const XI = require('./welink-export-import');

const DAY = 86400000;
const ZONE = 8 * 3600000;
const SEG_GAP = 1800000;
const SCHEMA_VERSION = '1';
const NOISE_CT = /RECALL|REVOKE|SYSTEM|NOTIFY|NOTICE|ROBOT/i;
const SYSTEM_PLACEHOLDER_ONLY = /^\[(?:卡片消息|卡片|图片|文件|语音|表情|链接|视频|合并转发|聊天记录|位置|名片|动画表情|语音通话|视频通话|小程序|image|file|voice|video|sticker|card|link)(?:[:：][^\]]{0,32})?\]$/i;
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/g;
const WORK_RE = /定位|复现|调试|分析|排[查除]|验证|测试|回归|开发|接口|代码|脚本|数据|配置|故障|问题|需求|改动|上线|交付|评审|方案|结论|决策|建议|设计|文档|材料|整理|提交|解决|修[正改复]|协调|组织|对齐|推动|推进|沟通|安排|跟进|优化|实现|支持|同步|确认|补充|处理|梳理|更新|答疑|培训|讲解|排期|版本|性能|日志|指标|风险|原因|切换|部署|编译|合并|重试|回滚|修订|负责|检查|完成|根因|走查|重构|评估|协助|联调|复盘|debug|fix|review|deploy|test/i;

const h16 = s => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
const cleanText = s => String(s ?? '').replace(/\r\n?/g, '\n').replace(CONTROL_CHARS, '').trim();
const compact = s => String(s || '').normalize('NFKC').replace(/[\s\p{P}]/gu, '');
const plainName = s => String(s || '').normalize('NFKC').replace(/[\s·.,，。()（）]/g, '').toLowerCase();
const cleanConvTitle = (name, id) => String(name || '').replace(/[(（]\d{5,20}[)）](?:\(\d+\))?$/, '').trim() || id;
const monthOf = at => new Date(at + ZONE).getUTCMonth() + 1;
const dayOf = at => new Date(at + ZONE).getUTCDate();
const isoDateOf = at => new Date(at + ZONE).toISOString().slice(0, 10);
const hmOf = at => new Date(at + ZONE).toISOString().slice(11, 16);
const dayNoOf = at => Math.floor((at + ZONE) / DAY);

function loadDefaultSqlite() {
  try {
    const mod = require('node:sqlite');
    return mod?.DatabaseSync ? mod : null;
  } catch {
    return null;
  }
}

// 中文 2/3-gram + 英文数字词切分，让 FTS5 unicode61 对任意 2 字以上中文词都能精确命中。
function tokenizeForFts(...parts) {
  const tokens = new Set();
  const joined = parts.filter(Boolean).join(' ').normalize('NFKC').toLowerCase().slice(0, 1600);
  for (const m of joined.matchAll(/[a-z0-9][a-z0-9._-]{1,31}/g)) {
    const tok = m[0];
    tokens.add(tok);
    if (/[._-]/.test(tok)) {
      for (const sub of tok.split(/[._-]+/)) if (sub.length >= 2) tokens.add(sub);
    }
  }
  for (const m of joined.matchAll(/\p{Script=Han}+/gu)) {
    const run = m[0];
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    const maxLen = Math.min(run.length, 240);
    for (let i = 0; i < maxLen - 1; i++) {
      tokens.add(run.slice(i, i + 2));
      if (i + 3 <= maxLen) tokens.add(run.slice(i, i + 3));
    }
  }
  return [...tokens].join(' ');
}

function escapeFtsToken(term) {
  const clean = String(term || '').normalize('NFKC').toLowerCase().replace(/["*():^~\\]/g, '').trim();
  if (!clean) return '';
  return '"' + clean + '"';
}

function buildFtsMatchQuery(terms) {
  // 与 tokenizeForFts 严格对齐：FTS5 仅索引英文/数字词及中文 2/3-gram，绝不把 4-gram 放进 MATCH 挤掉有效词
  const ascii = [];
  const han3 = [];
  const han2 = [];
  const seen = new Set();
  for (const raw of terms) {
    const norm = String(raw || '').normalize('NFKC').toLowerCase().replace(/["*():^~\\]/g, '').trim();
    if (!norm || seen.has(norm)) continue;
    if (/^[a-z0-9][a-z0-9._-]*$/.test(norm)) {
      if (norm.length >= 2) { seen.add(norm); ascii.push('"' + norm + '"'); }
    } else if (/^\p{Script=Han}{2,3}$/u.test(norm)) {
      seen.add(norm);
      if (norm.length === 3) han3.push('"' + norm + '"');
      else han2.push('"' + norm + '"');
    }
  }
  // 为英文/数字专有名词保留优先配额，再均衡纳入中文 3-gram 与 2-gram（4-gram 仅用于段内重排打分）
  ascii.sort((a, b) => b.length - a.length);
  const picked = [
    ...ascii.slice(0, 10),
    ...han3.slice(0, 12),
    ...han2.slice(0, 12),
  ].slice(0, 28);
  return picked.join(' OR ');
}

function fileSig(filePath) {
  try {
    const st = fs.statSync(filePath);
    return `${st.size}:${Math.round(st.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

function readJsonlSync(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line) continue;
      try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
    }
    return out;
  } catch {
    return [];
  }
}

function yearBounds(year) {
  const start = Date.UTC(year, 0, 1, 0, 0, 0) - ZONE;
  const end = Date.UTC(year + 1, 0, 1, 0, 0, 0) - ZONE - 1;
  return { year, start, end };
}

class AnnualBadgeIndex {
  constructor({ dir, now = Date.now, sqlite } = {}) {
    this.dir = dir;
    this.now = now;
    this.sqlite = sqlite === undefined ? loadDefaultSqlite() : sqlite;
    this.dbs = new Map();
    this.ftsAvailable = new Map();
    this.schemaReady = new Map();
  }

  isSupported() {
    return !!(this.sqlite && typeof this.sqlite.DatabaseSync === 'function');
  }

  dbPath(owner, year) {
    return path.join(this.dir, 'annual-badges', `${h16(owner)}-${year}.index.sqlite`);
  }

  dbKey(owner, year) {
    return `${h16(owner)}:${year}`;
  }

  close(owner, year) {
    const key = this.dbKey(owner, year);
    const db = this.dbs.get(key);
    if (db) {
      try { db.close(); } catch { /* 已关闭 */ }
      this.dbs.delete(key);
      this.ftsAvailable.delete(key);
    }
  }

  closeOwner(owner) {
    const prefix = h16(owner) + ':';
    for (const [key, db] of [...this.dbs.entries()]) {
      if (!key.startsWith(prefix)) continue;
      try { db.close(); } catch { /* ignore */ }
      this.dbs.delete(key);
      this.ftsAvailable.delete(key);
    }
  }

  closeAll() {
    for (const db of this.dbs.values()) {
      try { db.close(); } catch { /* ignore */ }
    }
    this.dbs.clear();
    this.ftsAvailable.clear();
  }

  dropIndex(owner, year) {
    this.close(owner, year);
    const base = this.dbPath(owner, year);
    this.schemaReady.delete(base);
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(base + suffix, { force: true }); } catch { /* ignore */ }
    }
  }

  dropOwner(owner) {
    this.closeOwner(owner);
    const root = path.join(this.dir, 'annual-badges');
    const prefix = h16(owner) + '-';
    for (const file of [...this.schemaReady.keys()]) {
      if (path.basename(file).startsWith(prefix)) this.schemaReady.delete(file);
    }
    try {
      for (const name of fs.readdirSync(root)) {
        if (name.startsWith(prefix) && /\.index\.sqlite(?:-wal|-shm)?$/.test(name)) {
          fs.rmSync(path.join(root, name), { force: true });
        }
      }
    } catch { /* 目录可能不存在 */ }
  }

  open(owner, year) {
    if (!this.isSupported()) return null;
    const key = this.dbKey(owner, year);
    if (this.dbs.has(key)) return this.dbs.get(key);
    const file = this.dbPath(owner, year);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const create = () => {
      const existedBefore = fs.existsSync(file);
      const db = new this.sqlite.DatabaseSync(file);
      try {
        const ready = this.schemaReady.get(file);
        if (ready && existedBefore) {
          db.exec('PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
          this.ftsAvailable.set(key, !!ready.hasFts);
          return db;
        }
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;');
        this.initSchema(db, owner, year, key);
        this.schemaReady.set(file, { hasFts: !!this.ftsAvailable.get(key) });
        return db;
      } catch (err) {
        // 损坏文件在 PRAGMA/建表失败时必须先释放连接句柄，否则 Windows 下 dropIndex 会遇 EBUSY 无法自愈
        try { db.close(); } catch { /* ignore */ }
        throw err;
      }
    };
    let db;
    try {
      db = create();
    } catch {
      // 坏索引文件自动重建（纯派生缓存，不丢原始聊天）
      this.dropIndex(owner, year);
      db = create();
    }
    this.dbs.set(key, db);
    return db;
  }

  initSchema(db, owner, year, key) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conv_sync (
        conv_key TEXT PRIMARY KEY,
        conv_id TEXT NOT NULL,
        conv_name TEXT NOT NULL DEFAULT '',
        is_group INTEGER NOT NULL DEFAULT 0,
        sig TEXT NOT NULL,
        row_count INTEGER NOT NULL DEFAULT 0,
        mine_count INTEGER NOT NULL DEFAULT 0,
        from_import INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_key TEXT NOT NULL,
        conv_key TEXT NOT NULL,
        conv_id TEXT NOT NULL,
        conv_name TEXT NOT NULL DEFAULT '',
        is_group INTEGER NOT NULL DEFAULT 0,
        sender_id TEXT NOT NULL DEFAULT '',
        sender_name TEXT NOT NULL DEFAULT '',
        is_me INTEGER NOT NULL DEFAULT 0,
        at INTEGER NOT NULL,
        month INTEGER NOT NULL,
        text TEXT NOT NULL,
        searchable INTEGER NOT NULL DEFAULT 1,
        from_import INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_conv_msg ON messages(conv_key, msg_key);
      CREATE INDEX IF NOT EXISTS idx_messages_conv_at ON messages(conv_key, at, rowid);
      CREATE INDEX IF NOT EXISTS idx_messages_group_month ON messages(is_group, month, at);
      CREATE INDEX IF NOT EXISTS idx_messages_conv_me ON messages(conv_key, is_me);
    `);

    const getMeta = db.prepare('SELECT v FROM meta WHERE k = ?');
    const ver = getMeta.get('schema_version')?.v;
    const savedOwner = getMeta.get('owner')?.v;
    const savedYear = getMeta.get('year')?.v;
    if ((ver && ver !== SCHEMA_VERSION) || (savedOwner && savedOwner !== owner) || (savedYear && savedYear !== String(year))) {
      db.exec('DELETE FROM messages; DELETE FROM conv_sync; DELETE FROM meta;');
      try { db.exec('DROP TABLE IF EXISTS messages_fts;'); } catch { /* ignore */ }
    }

    let hasFts = false;
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(tokens, tokenize='unicode61');`);
      hasFts = true;
    } catch {
      hasFts = false;
    }
    this.ftsAvailable.set(key, hasFts);

    if (ver !== SCHEMA_VERSION || savedOwner !== owner || savedYear !== String(year)) {
      db.exec('BEGIN');
      try {
        const setMeta = db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)');
        setMeta.run('schema_version', SCHEMA_VERSION);
        setMeta.run('owner', owner);
        setMeta.run('year', String(year));
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    }
  }

  // 每次短操作后自动关闭 SQLite 连接（本地 SSD 打开耗时 <1ms），避免 Windows 下长期持有文件句柄锁住临时/清理目录。
  withDb(owner, year, fn) {
    const db = this.open(owner, year);
    if (!db) return null;
    try {
      return fn(db);
    } finally {
      this.close(owner, year);
    }
  }

  // 增量同步该账号在 year 年的全部可用私聊 + 群聊（严格遵循排除规则与 collectGroups）
  sync({ archive, owner, settings = {}, year, signal } = {}) {
    if (!this.isSupported()) return { ok: false, supported: false };
    return this.withDb(owner, year, db => {
    const key = this.dbKey(owner, year);
    const hasFts = !!this.ftsAvailable.get(key);
    const { start, end } = yearBounds(year);
    const exclude = AB.exclusion(settings);
    const archiveIgnored = typeof archive.ignored === 'function' ? archive.ignored() : () => false;
    const allowGroups = settings.collectGroups !== false;
    const isMine = account => sameAccount(account, owner) || settings.extraIds?.some(x => sameStrict(account, x)) === true;

    let archIdx = { owner, convs: {}, names: {} };
    try { archIdx = archive.loadIndex(owner); } catch { /* 新用户可能仅有导入 */ }
    const imports = typeof archive.imports === 'function' ? archive.imports() : null;
    let impIdx = { convs: {}, files: {} };
    try { if (imports) impIdx = imports.loadIndex(owner) || { convs: {}, files: {} }; } catch { impIdx = { convs: {}, files: {} }; }

    // 与 annual-badges.js 一致的私聊账号归并（大小写 + 纯数字唯一同号同名）
    const samePerson = (a, b) => sameStrict(a, b) || String(a).toLowerCase() === String(b).toLowerCase();
    const archPriv = Object.entries(archIdx.convs || {}).filter(([, m]) => m?.group === false);
    const digitToArch = new Map();
    for (const [k, m] of Object.entries(impIdx.convs || {})) {
      if (m?.group !== false || !/^\d{5,12}$/.test(k) || archPriv.some(([a]) => samePerson(a, k))) continue;
      const impNames = new Set([m.name, ...(m.names || [])].map(plainName).filter(Boolean));
      if (!impNames.size) continue;
      const hits = archPriv.filter(([aid, am]) => welinkAcc.same(aid, k) && [archIdx.names?.[aid], am?.name].map(plainName).some(n => n && impNames.has(n)));
      if (hits.length === 1) digitToArch.set(k, hits[0][0]);
    }
    const sameConv = (archId, impKey) => samePerson(archId, impKey) || digitToArch.get(impKey) === archId;

    // 收集目标会话表：私聊 + 群聊
    const targets = new Map(); // convKey -> descriptor
    const isExcluded = (id, names, isGroup) => {
      if (!isGroup && isMine(id)) return true;
      if (isGroup && !allowGroups) return true;
      for (const n of names) {
        if (exclude({ id, name: n, alias: archIdx.names?.[id] || '', group: isGroup })) return true;
        if (isGroup && archiveIgnored(id, { name: n, group: true })) return true;
      }
      return false;
    };

    // 1. 归档中的会话
    for (const [id, meta] of Object.entries(archIdx.convs || {})) {
      if (!valid(id) || (meta?.group !== false && meta?.group !== true)) continue;
      const isGroup = meta.group === true;
      const impKeys = imports
        ? Object.keys(impIdx.convs || {}).filter(k => (isGroup ? impIdx.convs[k]?.group === true && k === id : impIdx.convs[k]?.group === false && sameConv(id, k)))
        : [];
      const allNames = [
        archIdx.names?.[id],
        meta.name,
        ...impKeys.flatMap(k => [impIdx.convs[k]?.name, ...(impIdx.convs[k]?.names || [])]),
      ].filter(Boolean);
      if (isExcluded(id, allNames.length ? allNames : [''], isGroup)) continue;
      const rawName = isGroup ? cleanConvTitle(meta.name || impKeys.map(k => impIdx.convs[k]?.name).find(Boolean), id) : (cleanSeedName(archIdx.names?.[id] || meta.name || '', id) || id);
      const ck = h16((isGroup ? 'g:' : 'p:') + id);
      const archFile = archive.file(owner, id);
      const impFiles = impKeys.map(k => ({ key: k, path: imports.file(owner, k), meta: impIdx.convs[k] }));
      const sig = [
        SCHEMA_VERSION, id, rawName, isGroup ? 1 : 0,
        fileSig(archFile),
        ...impFiles.map(f => `${f.key}=${fileSig(f.path)}`),
      ].join('|');
      targets.set(ck, { convKey: ck, convId: id, convName: rawName, isGroup, archFile, impFiles, sig });
    }

    // 2. 仅存在于导入中的会话
    if (imports) {
      for (const [id, meta] of Object.entries(impIdx.convs || {})) {
        if (!valid(id) || (meta?.group !== false && meta?.group !== true)) continue;
        const isGroup = meta.group === true;
        const already = [...targets.values()].some(t => t.isGroup === isGroup && (isGroup ? t.convId === id : sameConv(t.convId, id)));
        if (already) continue;
        const allNames = [meta.name, ...(meta.names || [])].filter(Boolean);
        if (isExcluded(id, allNames.length ? allNames : [''], isGroup)) continue;
        const rawName = isGroup ? cleanConvTitle(meta.name, id) : (cleanSeedName(meta.name || '', id) || id);
        const ck = h16((isGroup ? 'g:' : 'p:') + id);
        const impFile = imports.file(owner, id);
        const sig = [SCHEMA_VERSION, id, rawName, isGroup ? 1 : 0, 'importOnly', `${id}=${fileSig(impFile)}`].join('|');
        targets.set(ck, { convKey: ck, convId: id, convName: rawName, isGroup, archFile: null, impFiles: [{ key: id, path: impFile, meta }], sig });
      }
    }

    // 对比现有 conv_sync 表，找出要删除的和要增量刷新的会话
    const existing = new Map();
    for (const row of db.prepare('SELECT conv_key, sig, from_import FROM conv_sync').all()) {
      existing.set(row.conv_key, row);
    }

    const toRemove = [...existing.keys()].filter(ck => !targets.has(ck));
    const toSync = [...targets.values()].filter(t => existing.get(t.convKey)?.sig !== t.sig);

    const delMsgByConv = db.prepare('DELETE FROM messages WHERE conv_key = ?');
    const delFtsByConv = hasFts ? db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE conv_key = ?)') : null;
    const delConvSync = db.prepare('DELETE FROM conv_sync WHERE conv_key = ?');
    const insMsg = db.prepare(`
      INSERT OR IGNORE INTO messages
        (msg_key, conv_key, conv_id, conv_name, is_group, sender_id, sender_name, is_me, at, month, text, searchable, from_import)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insFts = hasFts ? db.prepare('INSERT INTO messages_fts(rowid, tokens) VALUES (?, ?)') : null;
    const upsertConvSync = db.prepare(`
      INSERT OR REPLACE INTO conv_sync (conv_key, conv_id, conv_name, is_group, sig, row_count, mine_count, from_import, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const syncSig = h16([...targets.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}:${v.sig}`).join('\n'));
    const prevSyncSig = db.prepare('SELECT v FROM meta WHERE k = ?').get('sync_sig')?.v;

    // 先在内存中读取并规范化待更新会话，再合并为单次 SQLite 事务写入，避免每个会话单独 fsync
    const preparedSync = [];
    for (const target of toSync) {
      signal?.throwIfAborted();
      const { convKey, convId, convName, isGroup, archFile, impFiles, sig } = target;
      const archRows = archFile ? readJsonlSync(archFile) : [];
      const peerAlts = isGroup
        ? []
        : impFiles.flatMap(f => f.meta?.alts || []).filter(a => a && valid(a) && !isMine(a));
      const isPeer = a => sameAccount(a, convId) || peerAlts.some(x => sameAccount(a, x));

      let extraRows = [];
      if (impFiles.length) {
        const impAll = impFiles.flatMap(f => readJsonlSync(f.path));
        if (isGroup) {
          extraRows = XI.dedupe(archRows.map(r => ({ at: r.at, a: r.a, t: r.t })), impAll);
        } else {
          const toConv = r => (r.m || !r.a || isMine(r.a) || !isPeer(r.a) ? r : { ...r, a: convId });
          extraRows = XI.dedupe(
            archRows.filter(r => Number.isSafeInteger(r?.at)).map(toConv),
            impAll.map(toConv),
          );
        }
      }

      const seenMsg = new Set();
      const normalized = [];
      const pushRow = (row, fromImport) => {
        if (!Number.isSafeInteger(row?.at) || row.at < start || row.at > end) return;
        const mKey = String(row.id ?? '');
        if (!mKey || /^\d+-\d+$/.test(mKey) || !valid(row.a)) return;
        if (NOISE_CT.test(row.ct || '') || /撤回了一条消息|消息已撤回/.test(row.t || '') || isAutoReply(row.t || '')) return;
        const mine = isMine(row.a);
        if (!isGroup) {
          const other = isPeer(row.a);
          if (mine === other || (row.m && !mine)) return;
        }
        if (seenMsg.has(mKey)) return;
        seenMsg.add(mKey);

        const isText = (!row.ct || /^(?:TEXT|TEXT_MSG|TEXT_MESSAGE)$/i.test(row.ct)) && typeof row.t === 'string';
        const rawText = typeof row.t === 'string' ? cleanText(row.t) : '';
        if (!rawText) return;
        if (AB.holdReason(rawText)) return; // 提示注入消息不入库
        const masked = AB.maskSecrets(rawText); // 凭据必须打码后再落本地索引
        const isQuoteOnly = /^\s*(?:>|引用|转发|「.{0,40}」\s*\n)/.test(masked);
        const isPlaceholder = !isText || SYSTEM_PLACEHOLDER_ONLY.test(masked);
        const searchable = !isPlaceholder && !isQuoteOnly && compact(masked).length >= 2 ? 1 : 0;

        let senderName = '我';
        if (!mine) {
          if (!isGroup) {
            senderName = convName;
          } else {
            const rawSender = archIdx.names?.[row.a] || row.n || '';
            senderName = cleanSeedName(rawSender, row.a) || row.a;
          }
        }
        normalized.push({
          msgKey: mKey,
          senderId: String(row.a || ''),
          senderName: cleanText(senderName).slice(0, 32),
          isMe: mine ? 1 : 0,
          at: row.at,
          month: monthOf(row.at),
          text: masked.slice(0, 1200),
          searchable,
          fromImport: fromImport ? 1 : 0,
        });
      };

      for (const r of archRows) pushRow(r, false);
      for (const r of extraRows) pushRow(r, true);
      normalized.sort((a, b) => a.at - b.at);
      preparedSync.push({ convKey, convId, convName, isGroup, sig, normalized });
    }

    let syncedConvs = 0;
    if (toRemove.length || preparedSync.length || prevSyncSig !== syncSig) {
      db.exec('BEGIN');
      try {
        for (const ck of toRemove) {
          if (delFtsByConv) delFtsByConv.run(ck);
          delMsgByConv.run(ck);
          delConvSync.run(ck);
        }
        for (const item of preparedSync) {
          const { convKey, convId, convName, isGroup, sig, normalized } = item;
          let mineCount = 0;
          let hasImport = 0;
          if (delFtsByConv) delFtsByConv.run(convKey);
          delMsgByConv.run(convKey);
          for (const r of normalized) {
            if (r.isMe) mineCount++;
            if (r.fromImport) hasImport = 1;
            const res = insMsg.run(
              r.msgKey, convKey, convId, convName, isGroup ? 1 : 0,
              r.senderId, r.senderName, r.isMe, r.at, r.month, r.text, r.searchable, r.fromImport,
            );
            if (insFts && r.searchable && res?.lastInsertRowid) {
              const toks = tokenizeForFts(r.text, convName, r.isMe ? '' : r.senderName);
              if (toks) insFts.run(res.lastInsertRowid, toks);
            }
          }
          upsertConvSync.run(convKey, convId, convName, isGroup ? 1 : 0, sig, normalized.length, mineCount, hasImport, this.now());
          syncedConvs++;
        }
        if (prevSyncSig !== syncSig) {
          db.prepare('INSERT OR REPLACE INTO meta(k, v) VALUES (?, ?)').run('sync_sig', syncSig);
        }
        db.exec('COMMIT');
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw e;
      }
    }

    const totalRow = db.prepare('SELECT COUNT(*) AS n, MAX(from_import) AS imp FROM messages').get();

    return {
      ok: true,
      supported: true,
      syncSig,
      syncedConvs,
      removedConvs: toRemove.length,
      totalRows: Number(totalRow?.n || 0),
      usedImports: Number(totalRow?.imp || 0) > 0,
    };
    });
  }

  // 列出当前账号在指定年份的活跃群聊（按本人发言条数降序）
  listActiveGroups({ owner, year, settings = {}, minMine = 1, limit = 30, defaultLimit = 8, defaultMinMine = 5 } = {}) {
    if (!this.isSupported() || settings.collectGroups === false) return [];
    return this.withDb(owner, year, db => {
    const exclude = AB.exclusion(settings);
    const rows = db.prepare(`
      SELECT conv_key, conv_id, conv_name, row_count, mine_count
      FROM conv_sync
      WHERE is_group = 1 AND row_count > 0 AND mine_count >= ?
      ORDER BY mine_count DESC, row_count DESC
      LIMIT ?
    `).all(minMine, limit * 2);

    const out = [];
    for (const r of rows) {
      if (exclude({ id: r.conv_id, name: r.conv_name, group: true })) continue;
      out.push({
        id: r.conv_id,
        key: r.conv_key,
        name: r.conv_name || r.conv_id,
        total: Number(r.row_count || 0),
        mine: Number(r.mine_count || 0),
        defaultSelected: out.length < defaultLimit && Number(r.mine_count || 0) >= defaultMinMine,
      });
      if (out.length >= limit) break;
    }
    return out;
    });
  }

  // 将某会话下围绕 anchorRowId/anchorAt 的 30 分钟内邻近消息聚合成对话段
  segmentAround(db, convKey, anchorAt, maxRows = 14) {
    const dayStart = dayNoOf(anchorAt) * DAY - ZONE;
    const dayEnd = dayStart + DAY - 1;
    const rows = db.prepare(`
      SELECT rowid, conv_key, conv_id, conv_name, is_group, sender_id, sender_name, is_me, at, month, text, searchable, from_import
      FROM messages
      WHERE conv_key = ? AND at >= ? AND at <= ? AND searchable = 1
      ORDER BY at ASC, rowid ASC
    `).all(convKey, dayStart, dayEnd);
    if (!rows.length) return null;

    // 找到最接近 anchorAt 的行
    let bestIdx = 0, bestDiff = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const diff = Math.abs(rows[i].at - anchorAt);
      if (diff < bestDiff) { bestDiff = diff; bestIdx = i; }
    }
    // 沿前后扩展同一 30 分钟对话段
    let lo = bestIdx, hi = bestIdx;
    while (lo > 0 && rows[lo].at - rows[lo - 1].at <= SEG_GAP) lo--;
    while (hi < rows.length - 1 && rows[hi + 1].at - rows[hi].at <= SEG_GAP) hi++;
    const segRows = rows.slice(lo, hi + 1);
    const anchorPos = bestIdx - lo;
    // 超过 maxRows 时以锚点为中心截取
    let slice = segRows;
    if (segRows.length > maxRows) {
      const half = Math.floor(maxRows / 2);
      const start = Math.max(0, Math.min(segRows.length - maxRows, anchorPos - half));
      slice = segRows.slice(start, start + maxRows);
    }
    return {
      segStartAt: segRows[0].at,
      segEndAt: segRows[segRows.length - 1].at,
      anchorAt: rows[bestIdx].at,
      anchorRowId: rows[bestIdx].rowid,
      rows: slice,
      anchorIdxInSlice: Math.max(0, slice.findIndex(r => r.rowid === rows[bestIdx].rowid)),
    };
  }

  // 解析自由问答查询词（点名伙伴/群、月份、中英文关键词、泛问判定）
  parseQuery(question, convs, history = [], { forceHistory = false } = {}) {
    const q = String(question || '').normalize('NFKC').toLowerCase();
    const namedConvs = new Set();
    const months = new Set();
    const terms = new Set();
    let rest = q;

    for (const c of convs) {
      const raw = String(c.conv_name || '').normalize('NFKC').trim().toLowerCase();
      const short = cleanSeedName(raw, c.conv_id || '').split(/[（(【]/)[0].trim();
      const candidates = [...new Set([raw, short].filter(n => Array.from(n).length >= 2))].sort((a, b) => b.length - a.length);
      for (const n of candidates) {
        if (q.includes(n)) {
          namedConvs.add(c.conv_key);
          rest = rest.replaceAll(n, ' ');
          break;
        }
      }
    }

    rest = rest.replace(/(?<!\d)(1[0-2]|0?[1-9])\s*月|上半年|下半年|年初|年底/g, (word, m) => {
      const range = { 上半年: [1, 6], 下半年: [7, 12], 年初: [1, 3], 年底: [10, 12] }[word] || [+m, +m];
      for (let i = range[0]; i <= range[1]; i++) months.add(i);
      return ' ';
    }).replace(/这一年|今年|我的|什么|哪些|有没有|怎么|最常|哪类|哪段时间|哪位|同事|伙伴|一起|帮我|我和|说过|聊过|讨论过|关于|我在忙|我做了|我做过|那他|那她|他们|后来|后面|还有|继续|展开|详细|具体|刚才|上面|前面|那个|这个|措施|情况|结果/g, ' ');

    const extractTerms = text => {
      for (const token of text.match(/[a-z0-9][a-z0-9._-]*|\p{Script=Han}{2,}/gu) || []) {
        if (/^[a-z0-9]/.test(token)) {
          if (token.length >= 2) terms.add(token);
        } else {
          for (let n = 2; n <= Math.min(4, token.length); n++) {
            for (let j = n; j <= token.length; j++) terms.add(token.slice(j - n, j));
          }
        }
      }
    };
    extractTerms(rest);

    // 多轮追问：若本轮词很少或首次检索未命中（如「那后面还补充了什么防复发措施？」），融合前序问题的实体和关键词
    let usedHistory = false;
    if (Array.isArray(history) && history.length && (forceHistory || (terms.size < 2 && !namedConvs.size))) {
      usedHistory = true;
      const recent = history.slice(-2);
      for (const turn of recent) {
        const prevQ = String(turn?.question || '').normalize('NFKC').toLowerCase();
        if (!prevQ) continue;
        for (const c of convs) {
          const raw = String(c.conv_name || '').normalize('NFKC').trim().toLowerCase();
          const short = cleanSeedName(raw, c.conv_id || '').split(/[（(【]/)[0].trim();
          for (const n of [raw, short]) {
            if (Array.from(n).length >= 2 && prevQ.includes(n)) { namedConvs.add(c.conv_key); break; }
          }
        }
        extractTerms(prevQ.replace(/这一年|今年|我的|什么|哪些|有没有|怎么|最常|哪类|哪段时间|哪位|同事|伙伴|一起|帮我|我和|说过|聊过|讨论过|关于/g, ' '));
      }
    }

    const general = !namedConvs.size && !months.size &&
      /最常|最忙|最[多频]|老搭档|哪段时间|重要决定|约定|忘掉|回顾|总结|做了什么|做过什么|忙了什么|哪些事|哪些问题|帮同事|评价|协作|关系|风格|特点|表现|排名|一共/.test(q);

    return { namedConvs, months, terms, general, usedHistory };
  }

  // FTS5 毫秒级问答检索（支持私聊+活跃群聊、范围/月份/同事或群过滤、多轮追问实体融合）
  searchQa({
    owner, year, settings = {}, question,
    scope = 'all', month = 0, peer = '', groups = null, history = [],
    defaultGroupMinMine = 5, defaultGroupLimit = 8, maxSegs = 14, budget = 12000,
  } = {}) {
    return this.withDb(owner, year, db => {
    const key = this.dbKey(owner, year);
    const hasFts = !!this.ftsAvailable.get(key);
    const exclude = AB.exclusion(settings);
    const allowGroupsSetting = settings.collectGroups !== false;

    const allConvs = db.prepare(`
      SELECT conv_key, conv_id, conv_name, is_group, row_count, mine_count, from_import
      FROM conv_sync
      WHERE row_count > 0
      ORDER BY is_group ASC, row_count DESC, conv_id ASC
    `).all().filter(c => {
      if (c.is_group && !allowGroupsSetting) return false;
      return !exclude({ id: c.conv_id, name: c.conv_name, group: !!c.is_group });
    });

    const empty = {
      text: '', chars: 0, hitSegs: 0, hitPeers: 0, hitGroups: 0, usedImports: false,
      refMonths: new Map(), sources: new Map(), peerNames: new Map(), refMeta: new Map(),
      mask: Object.assign(s => String(s ?? ''), { hasLeak: () => false }), corpus: '',
    };
    if (!allConvs.length) return empty;

    // 确定本次检索允许的会话集合
    const explicitGroups = Array.isArray(groups) ? new Set(groups.map(String)) : null;
    const peerNeedle = String(peer || '').normalize('NFKC').trim().toLowerCase();
    const defaultActiveGroupKeys = new Set(
      allConvs
        .filter(c => c.is_group && c.mine_count >= defaultGroupMinMine)
        .sort((a, b) => b.mine_count - a.mine_count || b.row_count - a.row_count)
        .slice(0, defaultGroupLimit)
        .map(c => c.conv_key),
    );

    const parsedAll = this.parseQuery(question, allConvs, history);
    const allowedConvs = allConvs.filter(c => {
      if (scope === 'private' && c.is_group) return false;
      if (scope === 'group' && !c.is_group) return false;
      if (c.is_group) {
        if (explicitGroups) {
          if (!explicitGroups.has(c.conv_id) && !explicitGroups.has(c.conv_key)) return false;
        } else if (scope !== 'group') {
          // 默认模式（scope='all'）：纳入活跃项目群（本人发言 >= 5 条的前 8 个），或问题/筛选里明确点名的群
          const namedOrFiltered = parsedAll.namedConvs.has(c.conv_key) ||
            (peerNeedle && (c.conv_name.toLowerCase().includes(peerNeedle) || c.conv_id.toLowerCase().includes(peerNeedle)));
          if (!defaultActiveGroupKeys.has(c.conv_key) && !namedOrFiltered) return false;
        }
      }
      if (peerNeedle) {
        const hitConv = c.conv_name.toLowerCase().includes(peerNeedle) || c.conv_id.toLowerCase().includes(peerNeedle);
        if (!hitConv) return false;
      }
      return true;
    });

    if (!allowedConvs.length) return empty;

    const convByKey = new Map(allowedConvs.map(c => [c.conv_key, c]));
    // 稳定的会话 1-based 序号（私聊按条数降序排前，群聊随后），兼容旧单测段号语义
    const convOrder = new Map(allowedConvs.map((c, idx) => [c.conv_key, idx + 1]));

    const filterMonth = Number.isInteger(Number(month)) && Number(month) >= 1 && Number(month) <= 12 ? Number(month) : 0;
    const allowedKeys = allowedConvs.map(c => c.conv_key);
    const placeholders = allowedKeys.map(() => '?').join(',');
    const monthClause = filterMonth ? ' AND m.month = ?' : '';
    const baseParams = filterMonth ? [...allowedKeys, filterMonth] : [...allowedKeys];

    const runSearch = parsedQ => {
      const months = filterMonth ? new Set([filterMonth]) : parsedQ.months;
      const ftsQuery = buildFtsMatchQuery(parsedQ.terms);
      let candidateRows = [];
      // 1. FTS5 精准关键词召回
      if (ftsQuery && hasFts) {
        try {
          const sql = `
            SELECT m.rowid, m.conv_key, m.conv_id, m.conv_name, m.is_group, m.sender_name, m.is_me, m.at, m.month, m.text, m.from_import,
                   bm25(messages_fts) AS rank
            FROM messages_fts
            JOIN messages m ON m.rowid = messages_fts.rowid
            WHERE messages_fts MATCH ? AND m.searchable = 1 AND m.conv_key IN (${placeholders})${monthClause}
            ORDER BY rank ASC, m.at DESC
            LIMIT 160
          `;
          candidateRows = db.prepare(sql).all(ftsQuery, ...baseParams);
        } catch {
          candidateRows = [];
        }
      } else if (parsedQ.terms.size && !hasFts) {
        // 无 FTS5 时退化为单库扫描（仍比扫 60 次 JSONL 快得多）
        const rows = db.prepare(`
          SELECT rowid, conv_key, conv_id, conv_name, is_group, sender_name, is_me, at, month, text, from_import
          FROM messages
          WHERE searchable = 1 AND conv_key IN (${placeholders})${monthClause}
        `).all(...baseParams);
        for (const r of rows) {
          const lower = r.text.toLowerCase();
          let hit = false;
          for (const t of parsedQ.terms) if (lower.includes(t)) { hit = true; break; }
          if (hit) candidateRows.push({ ...r, rank: -1 });
        }
      }

      // 2. 补充点名伙伴/群聊或指定月份的候选消息
      if (parsedQ.namedConvs.size) {
        const namedAllowed = [...parsedQ.namedConvs].filter(k => convByKey.has(k));
        if (namedAllowed.length) {
          const np = namedAllowed.map(() => '?').join(',');
          const extra = db.prepare(`
            SELECT rowid, conv_key, conv_id, conv_name, is_group, sender_name, is_me, at, month, text, from_import
            FROM messages
            WHERE searchable = 1 AND conv_key IN (${np})${monthClause}
            ORDER BY at DESC
            LIMIT 120
          `).all(...(filterMonth ? [...namedAllowed, filterMonth] : namedAllowed));
          candidateRows.push(...extra.map(r => ({ ...r, rank: 0 })));
        }
      }

      if (!parsedQ.terms.size && !parsedQ.namedConvs.size && months.size) {
        const mList = [...months];
        const mp = mList.map(() => '?').join(',');
        const extra = db.prepare(`
          SELECT rowid, conv_key, conv_id, conv_name, is_group, sender_name, is_me, at, month, text, from_import
          FROM messages
          WHERE searchable = 1 AND conv_key IN (${placeholders}) AND month IN (${mp})
          ORDER BY at DESC
          LIMIT 120
        `).all(...allowedKeys, ...mList);
        candidateRows.push(...extra.map(r => ({ ...r, rank: 0 })));
      }

      // 按候选行聚合成对话段，并计算精准分
      const segs = new Map(); // convKey + '|' + segStartAt -> segInfo
      const dedupRows = new Map();
      for (const r of candidateRows) {
        if (!dedupRows.has(r.rowid)) dedupRows.set(r.rowid, r);
      }

      for (const r of dedupRows.values()) {
        const seg = this.segmentAround(db, r.conv_key, r.at, 14);
        if (!seg) continue;
        const sk = `${r.conv_key}|${seg.segStartAt}`;
        if (segs.has(sk)) continue;

        let termScore = 0;
        let bestRowIdx = seg.anchorIdxInSlice;
        let bestRowScore = -1;
        for (let idx = 0; idx < seg.rows.length; idx++) {
          const line = seg.rows[idx];
          const content = compact(line.text.replace(/\[[^\]]{1,16}\]/g, ''));
          if (content.length < 2 || /^(收到|好的?|嗯|哈|谢谢|辛苦了?|没问题|ok|明白|知道了)+$/i.test(content)) continue;
          const lower = `${line.text} ${line.sender_name || ''}`.normalize('NFKC').toLowerCase();
          let rowScore = 0;
          for (const t of parsedQ.terms) if (lower.includes(t)) rowScore += Math.min(t.length, 4) - 1;
          if (rowScore > bestRowScore) { bestRowScore = rowScore; bestRowIdx = idx; }
          termScore = Math.max(termScore, rowScore);
        }
        const anchorRow = seg.rows[bestRowIdx] || seg.rows[0];
        const byName = parsedQ.namedConvs.has(r.conv_key);
        const byMonth = months.has(anchorRow.month);
        const score = termScore + (byName ? 30 : 0) + (byMonth ? 6 : 0) + (peerNeedle ? 5 : 0);
        const hit = termScore > 0 || byName || (!parsedQ.terms.size && !parsedQ.namedConvs.size && (byMonth || !!peerNeedle));
        if (!hit) continue;
        segs.set(sk, {
          convKey: r.conv_key,
          conv: convByKey.get(r.conv_key),
          month: anchorRow.month,
          day: dayOf(anchorRow.at),
          segStartAt: seg.segStartAt,
          anchorAt: anchorRow.at,
          anchorRowId: anchorRow.rowid,
          rows: seg.rows,
          anchor: bestRowIdx,
          score,
          hit: true,
        });
      }
      return segs;
    };

    let parsed = this.parseQuery(question, allowedConvs, history);
    let segMap = runSearch(parsed);
    // 多轮追问兜底：本轮换用新措辞（未重复点名/主题词）导致零命中时，自动融合前序轮次实体与关键词回查一次
    if (!segMap.size && Array.isArray(history) && history.length && !parsed.usedHistory) {
      parsed = this.parseQuery(question, allowedConvs, history, { forceHistory: true });
      segMap = runSearch(parsed);
    }

    let pool = [...segMap.values()];
    const fallback = (parsed.general || (peerNeedle && !parsed.terms.size)) && pool.length < 2;
    if (fallback) {
      // 泛问：按月均匀抽样实质对话段
      const broadRows = db.prepare(`
        SELECT rowid, conv_key, conv_id, conv_name, is_group, sender_name, is_me, at, month, text, from_import
        FROM messages
        WHERE searchable = 1 AND length(text) >= 8 AND conv_key IN (${placeholders})${monthClause}
        ORDER BY at ASC
      `).all(...baseParams);
      const broadSegs = [];
      const seenSk = new Set(segMap.keys());
      const step = Math.max(1, Math.floor(broadRows.length / 80));
      for (let i = 0; i < broadRows.length; i += step) {
        const r = broadRows[i];
        const seg = this.segmentAround(db, r.conv_key, r.at, 12);
        if (!seg) continue;
        const sk = `${r.conv_key}|${seg.segStartAt}`;
        if (seenSk.has(sk)) continue;
        seenSk.add(sk);
        broadSegs.push({
          convKey: r.conv_key,
          conv: convByKey.get(r.conv_key),
          month: r.month,
          day: dayOf(r.at),
          segStartAt: seg.segStartAt,
          anchorAt: r.at,
          anchorRowId: r.rowid,
          rows: seg.rows,
          anchor: seg.anchorIdxInSlice,
          score: 1,
          hit: false,
        });
      }
      const combined = [...pool, ...broadSegs].sort((a, b) => a.month - b.month || a.day - b.day || a.segStartAt - b.segStartAt);
      const count = Math.min(maxSegs, combined.length);
      pool = count ? Array.from({ length: count }, (_, k) => {
        const group = combined.slice(Math.floor(k * combined.length / count), Math.floor((k + 1) * combined.length / count));
        return group.find(c => c.hit) || group[Math.floor(group.length / 2)];
      }) : [];
    }

    if (!pool.length) return empty;

    // 多样性重排，避免单一会话/单月占满预算
    const picked = [];
    const perConv = new Map();
    const perMonth = new Map();
    const rankOf = c => c.score / (1 + (perConv.get(c.convKey) || 0) + (perMonth.get(c.month) || 0) * 0.5);
    const workPool = [...pool];
    while (workPool.length && picked.length < maxSegs) {
      let best = 0;
      if (!fallback) {
        for (let j = 1; j < workPool.length; j++) if (rankOf(workPool[j]) > rankOf(workPool[best])) best = j;
      }
      const item = workPool.splice(best, 1)[0];
      picked.push(item);
      perConv.set(item.convKey, (perConv.get(item.convKey) || 0) + 1);
      perMonth.set(item.month, (perMonth.get(item.month) || 0) + 1);
    }

    // 为每个会话内的段按时间升序编 s1, s2...（使同会话段号稳定递增，完全兼容旧测试契约）
    const byConvSegs = new Map();
    for (const c of picked) {
      if (!byConvSegs.has(c.convKey)) byConvSegs.set(c.convKey, []);
      byConvSegs.get(c.convKey).push(c);
    }
    for (const list of byConvSegs.values()) {
      list.sort((a, b) => a.segStartAt - b.segStartAt);
      list.forEach((c, idx) => {
        c.ref = `${convOrder.get(c.convKey)}:s${idx + 1}`;
      });
    }

    const sources = new Map();
    const refMonths = new Map();
    const peerNames = new Map();
    const refMeta = new Map();
    const usedPeers = new Set();
    const usedGroups = new Set();
    const chunks = [];
    const bodies = [];
    let left = budget;
    let usedImports = false;

    for (const c of picked) {
      if (left <= 0) break;
      const isGroup = !!c.conv.is_group;
      const displayLabel = isGroup ? `[群聊] ${c.conv.conv_name}` : c.conv.conv_name;
      const header = `${c.ref} ${c.month}月 · ${displayLabel}`;
      const lines = [];
      let remaining = Math.min(1300, left) - header.length;
      for (let d = 0; d < c.rows.length && remaining > 4; d++) {
        for (const j of d ? [c.anchor - d, c.anchor + d] : [c.anchor]) {
          const row = c.rows[j];
          if (!row || row.month !== c.month) continue;
          const body = cleanText(row.text);
          if (!body) continue;
          const speaker = row.is_me ? '我' : (isGroup ? (row.sender_name || '群友') : c.conv.conv_name);
          const text = `${speaker}｜${body}`;
          if (text.length + 1 > remaining) continue;
          remaining -= text.length + 1;
          lines.push({ j, text, body, mine: !!row.is_me, fromImport: !!row.from_import });
        }
        if (!lines.length) break;
      }
      if (!lines.length) continue;
      lines.sort((a, b) => a.j - b.j);
      const chunk = [header, ...lines.map(r => r.text)].join('\n');
      chunks.push(chunk);
      left -= chunk.length + 1;
      for (const r of lines) {
        bodies.push(compact(r.body));
        if (r.fromImport) usedImports = true;
      }
      refMonths.set(c.ref, c.month);
      sources.set(c.ref, lines.map(r => ({ mine: r.mine, body: r.body })));
      peerNames.set(c.ref, isGroup ? `${c.conv.conv_name}（群）` : c.conv.conv_name);
      refMeta.set(c.ref, {
        ck: c.convKey,
        name: c.conv.conv_name,
        g: isGroup ? 1 : 0,
        at: c.anchorAt,
        m: c.month,
      });
      if (isGroup) usedGroups.add(c.convKey);
      else usedPeers.add(c.convKey);
    }

    const text = chunks.join('\n');
    return {
      text,
      chars: text.length,
      hitSegs: chunks.length,
      hitPeers: usedPeers.size + usedGroups.size,
      hitPrivatePeers: usedPeers.size,
      hitGroups: usedGroups.size,
      usedImports,
      refMonths,
      sources,
      peerNames,
      refMeta,
      mask: Object.assign(s => String(s ?? ''), { hasLeak: () => false }),
      corpus: bodies.join('\n'),
    };
    });
  }

  // 为「群聊+私聊融合述职证据包」从索引抽取工作锚点对话段
  meritMaterial({
    owner, year, settings = {},
    groups = null, defaultGroupMinMine = 5, defaultGroupLimit = 8,
    maxPrivates = 15, budget = 14000,
  } = {}) {
    return this.withDb(owner, year, db => {
    const exclude = AB.exclusion(settings);
    const allowGroupsSetting = settings.collectGroups !== false;

    const allConvs = db.prepare(`
      SELECT conv_key, conv_id, conv_name, is_group, row_count, mine_count, from_import
      FROM conv_sync
      WHERE row_count > 0
      ORDER BY row_count DESC, conv_id ASC
    `).all().filter(c => {
      if (c.is_group && !allowGroupsSetting) return false;
      return !exclude({ id: c.conv_id, name: c.conv_name, group: !!c.is_group });
    });

    const privates = allConvs.filter(c => !c.is_group).slice(0, maxPrivates);
    const explicitGroups = Array.isArray(groups) ? new Set(groups.map(String)) : null;
    const selectedGroups = allConvs
      .filter(c => {
        if (!c.is_group) return false;
        if (explicitGroups) return explicitGroups.has(c.conv_id) || explicitGroups.has(c.conv_key);
        return c.mine_count >= defaultGroupMinMine;
      })
      .sort((a, b) => b.mine_count - a.mine_count || b.row_count - a.row_count)
      .slice(0, explicitGroups ? 20 : defaultGroupLimit);

    const chosenConvs = [...privates, ...selectedGroups];
    if (!chosenConvs.length) return null;

    const stmtRows = db.prepare(`
      SELECT rowid, sender_name, is_me, at, month, text, from_import
      FROM messages
      WHERE conv_key = ? AND searchable = 1
      ORDER BY at ASC, rowid ASC
    `);

    let totalMsgs = 0;
    let minAt = Infinity, maxAt = 0;
    let usedImports = false;

    const convBuckets = chosenConvs.map((conv, convIdx) => {
      const rows = stmtRows.all(conv.conv_key);
      totalMsgs += Number(conv.row_count || rows.length);
      const isGroup = !!conv.is_group;
      const peerLabel = isGroup ? `[群聊] ${conv.conv_name}` : conv.conv_name;

      // 切分 30 分钟对话段
      const segs = [];
      let cur = null;
      for (const r of rows) {
        if (r.at < minAt) minAt = r.at;
        if (r.at > maxAt) maxAt = r.at;
        if (r.from_import) usedImports = true;
        const dNo = dayNoOf(r.at);
        if (!cur || cur.dayNo !== dNo || r.at - cur.lastAt > SEG_GAP) {
          cur = { dayNo: dNo, rows: [], lastAt: r.at };
          segs.push(cur);
        }
        cur.rows.push(r);
        cur.lastAt = r.at;
      }

      const months = new Map();
      segs.forEach((seg, segIdx) => {
        const cleanRows = [];
        for (const r of seg.rows) {
          const body = cleanText(r.text);
          const content = compact(body.replace(/\[[^\]]{1,16}\]/g, ''));
          if (!content || /^(收到|好的?|嗯+|哈+|谢谢|辛苦了|没问题|ok)+$/i.test(content)) continue;
          const speaker = r.is_me ? '我' : (isGroup ? (r.sender_name || '群友') : conv.conv_name);
          cleanRows.push({
            mine: !!r.is_me,
            text: `${speaker}｜${body}`,
            body,
            chars: content.length,
            month: r.month,
            at: r.at,
            rowid: r.rowid,
          });
        }
        if (!cleanRows.length) return;
        // 群聊必须包含本人发言，避免把别人的群聊成果当成我的
        if (isGroup && !cleanRows.some(r => r.mine)) return;
        // 优先挑选信息密度最高的工作发言作为锚点（含主导/落地/数据/链接等信号优先），避免停在泛泛开场句
        const scoreWorkRow = r => {
          let s = Math.min(r.chars, 80) / 10;
          if (/牵头|主导|攻克|重构|压测|降级|排查|定位|根因|修复|优化|落地|交付|解决|零故障|架构|预案/.test(r.body)) s += 8;
          if (/\d+(?:\.\d+)?\s*(?:%|％|ms|s|倍|条|次|万|小时|分钟)/i.test(r.body)) s += 4;
          if (/https?:\/\//i.test(r.body)) s += 4;
          return s;
        };
        const pickAnchor = predicate => {
          let bestIdx = -1, bestScore = -1;
          for (let i = 0; i < cleanRows.length; i++) {
            const r = cleanRows[i];
            if (!predicate(r)) continue;
            const sc = scoreWorkRow(r);
            if (sc > bestScore) { bestScore = sc; bestIdx = i; }
          }
          return bestIdx;
        };
        let anchor = pickAnchor(r => r.mine && r.chars >= 6 && WORK_RE.test(r.body));
        if (anchor < 0 && !isGroup) anchor = pickAnchor(r => r.chars >= 6 && WORK_RE.test(r.body));
        if (anchor < 0) return;

        const month = cleanRows[anchor].month;
        const ref = `${convIdx + 1}:s${segIdx + 1}`;
        const lines = [cleanRows[anchor]];
        let size = ref.length + peerLabel.length + 5 + cleanRows[anchor].text.length;
        for (let d = 1; d < cleanRows.length && size < 950; d++) {
          for (const j of [anchor - d, anchor + d]) {
            const row = cleanRows[j];
            if (!row || size + row.text.length + 1 > 1000) continue;
            if (j < anchor) lines.unshift(row); else lines.push(row);
            size += row.text.length + 1;
          }
        }
        if (!months.has(month)) months.set(month, []);
        months.get(month).push({
          ref, month, peerLabel, isGroup,
          convKey: conv.conv_key,
          convName: conv.conv_name,
          anchorAt: cleanRows[anchor].at,
          lines, size,
        });
      });

      const buckets = [...months.values()].map(list => AB.spread(list.length).map(k => list[k]));
      const ordered = [];
      for (let n = 0; buckets.some(b => b[n]); n++) {
        for (const b of buckets) if (b[n]) ordered.push(b[n]);
      }
      return ordered;
    });

    const refMonths = new Map();
    const sources = new Map();
    const peerNames = new Map();
    const refMeta = new Map();
    const bodies = [];
    const chunks = [];
    const usedPrivates = new Set();
    const usedGroups = new Set();
    let left = budget + 1;
    let chars = 0;

    for (let n = 0; convBuckets.some(p => p[n]) && left > 10; n++) {
      for (const [i, bucket] of convBuckets.entries()) {
        const seg = bucket[n];
        if (!seg || seg.size > left || refMonths.has(seg.ref)) continue;
        left -= seg.size;
        if (seg.isGroup) usedGroups.add(seg.convName);
        else usedPrivates.add(i);
        refMonths.set(seg.ref, seg.month);
        sources.set(seg.ref, seg.lines);
        peerNames.set(seg.ref, seg.isGroup ? `${seg.convName}（群）` : seg.convName);
        refMeta.set(seg.ref, {
          ck: seg.convKey,
          name: seg.convName,
          g: seg.isGroup ? 1 : 0,
          at: seg.anchorAt,
          m: seg.month,
        });
        chunks.push([`${seg.ref} · ${seg.peerLabel}`, ...seg.lines.map(r => r.text)].join('\n'));
        for (const row of seg.lines) {
          chars += row.chars;
          bodies.push(compact(row.body));
        }
      }
    }

    return {
      text: chunks.join('\n'),
      refMonths,
      sources,
      peerNames,
      refMeta,
      chars,
      peerCount: usedPrivates.size + usedGroups.size,
      privateCount: usedPrivates.size,
      groupCount: usedGroups.size,
      groupNames: [...usedGroups],
      msgCount: totalMsgs,
      scopeFrom: Number.isFinite(minAt) ? isoDateOf(minAt) : '',
      scopeTo: maxAt ? isoDateOf(maxAt) : '',
      usedImports,
      corpus: bodies.join('\n'),
      mask: Object.assign(s => String(s ?? ''), { hasLeak: () => false }),
    };
    });
  }

  // 根据隔离 convKey（16 位哈希）与 anchorAt 安全读取前后 N 条原始聊天上下文
  getContext({ owner, year, settings = {}, convKey, anchorAt, before = 6, after = 6 } = {}) {
    if (!this.isSupported()) return { ok: false, error: '当前环境暂不支持原文上下文索引。' };
    if (typeof convKey !== 'string' || !/^[a-f0-9]{16}$/.test(convKey)) {
      return { ok: false, error: '无效的会话定位标识。' };
    }
    return this.withDb(owner, year, db => {
    const meta = db.prepare('SELECT conv_id, conv_name, is_group FROM conv_sync WHERE conv_key = ?').get(convKey);
    if (!meta) return { ok: false, error: '找不到对应的本地聊天片段，记录可能已被清理。' };
    if (meta.is_group && settings.collectGroups === false) {
      return { ok: false, error: '助理设置已关闭群聊收集，暂不展示群聊原文。' };
    }
    const exclude = AB.exclusion(settings);
    if (exclude({ id: meta.conv_id, name: meta.conv_name, group: !!meta.is_group })) {
      return { ok: false, error: '该会话已在忽略名单中，不展示原文。' };
    }

    const beforeLim = Math.max(0, Math.min(20, Number(before) || 6));
    const afterLim = Math.max(0, Math.min(20, Number(after) || 6));
    const ts = Number(anchorAt) || 0;

    // 定位锚点行（时间最接近 anchorAt 的记录）
    let anchor = db.prepare(`
      SELECT rowid, sender_name, is_me, at, text
      FROM messages
      WHERE conv_key = ? AND at >= ?
      ORDER BY at ASC, rowid ASC
      LIMIT 1
    `).get(convKey, ts);
    if (!anchor) {
      anchor = db.prepare(`
        SELECT rowid, sender_name, is_me, at, text
        FROM messages
        WHERE conv_key = ?
        ORDER BY ABS(at - ?) ASC, rowid ASC
        LIMIT 1
      `).get(convKey, ts);
    }
    if (!anchor) return { ok: false, error: '未找到该时间点附近的原始消息。' };

    const prev = db.prepare(`
      SELECT rowid, sender_name, is_me, at, text
      FROM messages
      WHERE conv_key = ? AND (at < ? OR (at = ? AND rowid < ?))
      ORDER BY at DESC, rowid DESC
      LIMIT ?
    `).all(convKey, anchor.at, anchor.at, anchor.rowid, beforeLim).reverse();

    const next = db.prepare(`
      SELECT rowid, sender_name, is_me, at, text
      FROM messages
      WHERE conv_key = ? AND (at > ? OR (at = ? AND rowid > ?))
      ORDER BY at ASC, rowid ASC
      LIMIT ?
    `).all(convKey, anchor.at, anchor.at, anchor.rowid, afterLim);

    const rows = [...prev, anchor, ...next].map(r => ({
      at: r.at,
      date: isoDateOf(r.at),
      time: hmOf(r.at),
      sender: r.is_me ? '我' : (r.sender_name || meta.conv_name || '对方'),
      isMe: !!r.is_me,
      text: AB.maskSecrets(cleanText(r.text)),
      isAnchor: r.rowid === anchor.rowid,
    }));

    return {
      ok: true,
      convName: meta.conv_name || meta.conv_id,
      isGroup: !!meta.is_group,
      anchorIndex: prev.length,
      rows,
    };
    });
  }
}

module.exports = {
  AnnualBadgeIndex,
  tokenizeForFts,
  buildFtsMatchQuery,
  yearBounds,
};
