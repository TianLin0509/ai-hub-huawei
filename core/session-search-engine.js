'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { Worker } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const { SqliteSessionSearchIndex } = require('./session-search-sqlite-index.js');
const { SearchSourceMetaCache } = require('./search-source-meta-cache.js');
const { AppendScanCache } = require('./search-append-scan-cache.js');
const {
  collectSourceDescriptors,
  isMetadataOnlySignature,
  normalizePath,
  parseSourceDescriptor,
  providerForHubSession,
  providerLabel,
  titleOnlySourceFromDescriptor,
  titleOnlySources,
} = require('./session-search-sources.js');
const { FILES_VERSION } = require('./filelib-store.js');
const { agentLabelFor, finalizeFileOps } = require('./filelib-extract.js');
const filelibAcp = require('./filelib-acp.js');
const {
  DEFAULT_MAX_DOC_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_SOURCE_CHARS,
  DEFAULT_MAX_SOURCES,
  sqlitePathForLegacyCache,
} = require('./session-search-config.js');
const { transcriptMdPath, writeTranscriptMarkdown } = require('./session-transcript-md.js');

const PREWARM_AFTER_CHANGED_SOURCES = 32;
// 带 toolCalls 的来源类型：只有它们会有文件操作（群聊、纯标题来源没有）。
const FILE_SOURCE_TYPES = new Set(['claude', 'codex', 'kimi', 'gemini']);
const USER_STATE_VERSION = 1;

// Non-Codex adapters still materialize source text and retain conservative
// bounds. Codex uses a byte-filtered semantic stream, so its raw rollout size
// is not a proxy for memory use and must never trigger title-only degradation.

function clipSource(source, options = {}) {
  const maxSourceChars = Math.max(64 * 1024, Number(options.maxSourceChars) || DEFAULT_MAX_SOURCE_CHARS);
  const maxDocChars = Math.max(8 * 1024, Number(options.maxDocChars) || DEFAULT_MAX_DOC_CHARS);
  const preserveAll = options.preserveAll === true;
  const docs = [];
  let chars = 0;
  let truncated = false;
  for (const doc of (source && source.docs || [])) {
    const raw = String(doc && doc.text || '');
    if (!raw) continue;
    if (preserveAll) {
      const chunks = Math.max(1, Math.ceil(raw.length / maxDocChars));
      for (let chunkIndex = 0; chunkIndex < chunks; chunkIndex += 1) {
        const text = raw.slice(chunkIndex * maxDocChars, (chunkIndex + 1) * maxDocChars);
        const suffix = chunks > 1 ? `:chunk:${chunkIndex}` : '';
        docs.push({
          ...doc,
          id: `${doc.id || doc.eventId || 'doc'}${suffix}`,
          eventId: `${doc.eventId || doc.id || 'doc'}${suffix}`,
          text,
          ordinal: Number(doc.ordinal || 0) + chunkIndex / (chunks + 1),
        });
        chars += text.length;
      }
      continue;
    }
    const remaining = maxSourceChars - chars;
    if (remaining <= 0) { truncated = true; break; }
    const limit = Math.min(maxDocChars, remaining);
    const text = raw.length > limit ? raw.slice(0, limit) : raw;
    if (text.length < raw.length) truncated = true;
    docs.push({ ...doc, text });
    chars += text.length;
  }
  return {
    source: { ...source, docs, stale: !!(source && source.stale) || truncated, truncatedByStorageGuard: truncated },
    chars,
    truncated,
  };
}

class SessionSearchEngine {
  constructor(options = {}, emitStatus = () => {}) {
    this.backgroundWriter = options.backgroundWriter === true;
    this.writerOptions = { ...options, backgroundWriter: false };
    this.writer = null;
    this.writerLeaseToken = options.writerLeaseToken || null;
    this.writerRequest = null;
    this.retryState = new Map();
    this._sourceMetaCache = new SearchSourceMetaCache();
    // Only the writer reparses transcripts; it keeps records of large live
    // transcripts so each sync reads just what was appended since the last one.
    this._appendScanCache = new AppendScanCache();
    const databasePath = options.databasePath || sqlitePathForLegacyCache(options.cachePath);
    if (!databasePath) throw new Error('session search databasePath is required');
    this.options = {
      databasePath,
      cachePath: options.cachePath || null,
      claudeRoots: Array.isArray(options.claudeRoots) ? options.claudeRoots : [],
      // claudeRoots 里哪些是 CodeAgent 的记录目录（结果按 CodeAgent 标注、可单独筛选）。
      codeagentRoots: Array.isArray(options.codeagentRoots) ? options.codeagentRoots : [],
      codexRoots: Array.isArray(options.codexRoots) ? options.codexRoots : [],
      kimiRoots: Array.isArray(options.kimiRoots) ? options.kimiRoots : [],
      geminiRoots: Array.isArray(options.geminiRoots) ? options.geminiRoots : [],
      meetingDir: options.meetingDir || null,
      refreshTtlMs: Number(options.refreshTtlMs) || 60_000,
      cjkAuxBudgetMs: Math.max(50, Number(options.cjkAuxBudgetMs) || 600),
      // 升级后的文件库补抽（2026-12-12，审查 P2-4）：后台每轮最多做这么久，没做完的隔一会儿再做一轮；
      // 用户打开文件库或统一搜索（已表达意图）时一次做完。
      fileBackfillBudgetMs: options.fileBackfillBudgetMs != null ? Math.max(0, Number(options.fileBackfillBudgetMs) || 0) : 3000,
      fileBackfillIntervalMs: Math.max(10, Number(options.fileBackfillIntervalMs) || 20_000),
      writerThread: options.writerThread === true,
      maxSources: Math.max(20, Number(options.maxSources) || DEFAULT_MAX_SOURCES),
      maxFileBytes: Math.max(1024 * 1024, Number(options.maxFileBytes) || DEFAULT_MAX_FILE_BYTES),
      maxSourceChars: Math.max(64 * 1024, Number(options.maxSourceChars) || DEFAULT_MAX_SOURCE_CHARS),
      maxDocChars: Math.max(8 * 1024, Number(options.maxDocChars) || DEFAULT_MAX_DOC_CHARS),
      transcriptDir: options.transcriptDir || null,
      // 文件库：ACP 卡片会话的历史库目录；用户固定与打开次数的备份文件（索引库重建后找回）。
      acpHistoryDir: options.acpHistoryDir || null,
      filelibUserStatePath: options.filelibUserStatePath || null,
    };
    this.emitStatus = emitStatus;
    this._userStateTimer = null;
    this.index = new SqliteSessionSearchIndex(databasePath, options);
    // 短词（1~2 字，中文最常打的长度）要顺序扫「标题 / 我的提问 / AI 回答」三档。
    // 这几档一共十几 MB，冷缓存下第一次查要 1241ms；预热一次只要 ~75ms，之后同一个
    // 查询 65ms。放进 setImmediate：既不挡构造，也不挡第一次查询。
    // 后台写线程（prewarmOnOpen:false）不预热：查询走主线程与只读连接，写线程的这次全扫
    // 只是把同一批页再映射进本进程一遍（mmap 页按连接各算一次工作集），纯开销。
    // 查询进程（非写线程）启动后先把会话目录和最近 8 天的提问装进内存（实测 ~200ms），
    // 第一次搜索就不用现装；写线程每次提交后再增量同步，见 _scheduleCatalogSync。
    this._queryCatalog = options.prewarmOnOpen !== false;
    this._catalogTimer = null;
    if (options.prewarmOnOpen !== false) {
      setImmediate(() => { try { this.index.queryStore?.syncCatalog(); } catch { /* 搜索时会再同步 */ } });
      setImmediate(() => { try { this.index.prewarmShortTermScopes(); } catch { /* 预热失败无所谓 */ } });
    }
    this.refreshPromise = null;
    this._backfillTimer = null;
    this.lastRefreshAt = Number(this.index.getMeta('lastRefreshAt', 0)) || 0;
    const stats = this.index.getStats();
    const staleSources = Number(stats.staleSources) || 0;
    // 升级前建的库还有没抽过文件的来源：下一次刷新不走「刚刷过就跳过」的捷径，文件库也不能报「就绪 · 0 个」。
    this._fileBackfillPending = this._computeFileBackfillPending();
    this.statusValue = {
      phase: stats.sessions ? (staleSources ? 'ready_with_errors' : 'ready') : 'idle',
      ready: stats.sessions > 0,
      refreshing: false,
      indexedSources: this.index.getSourceSignatures().size,
      totalSources: this.index.getSourceSignatures().size,
      parsedSources: 0,
      reusedSources: 0,
      staleSources,
      lastRefreshAt: this.lastRefreshAt,
      contentUpdatedAt: Number(this.index.getMeta('contentUpdatedAt',0)) || 0,
      lastError: null,
      sourceErrors: [],
      index: stats,
      storage: 'sqlite-child-process',
      filelib: { state: stats.sessions && !this._fileBackfillPending ? 'ready' : 'idle', done: 0, total: 0, searchable: this._filelibSearchable() },
    };
    // 查询进程开库时：索引库是新建的（被删、损坏后重建）而备份里有固定与打开记录，就找回来。
    if (options.prewarmOnOpen !== false) this._restoreUserState();
  }

  _computeFileBackfillPending() {
    try {
      return !!this.index.db.prepare(`SELECT 1 FROM sources WHERE files_v < ? AND stale = 0
        AND (key LIKE 'claude:%' OR key LIKE 'codex:%' OR key LIKE 'kimi:%' OR key LIKE 'gemini:%') LIMIT 1`).get(FILES_VERSION);
    } catch { return false; }
  }

  _filelibSearchable() {
    try { return this.index.filelib.countVisible(); } catch { return 0; }
  }

  _fileMeta(session = {}) {
    const provider = session.provider || 'unknown';
    return {
      sessionKey: session.key, hubSessionId: session.hubSessionId || null, sessionTitle: session.title || null,
      provider, agentLabel: agentLabelFor(providerLabel(provider), session.model),
    };
  }

  // 一个刚解析完的来源：文件操作随会话正文同一个事务写入（replaceSource 的 fileWrite）。
  // 抽取失败只记诊断、不带文件操作，会话索引照常写。
  _fileWriteFor(parsed, diagnostics) {
    if (!parsed || !parsed.key) return null;
    try {
      const session = parsed.session || {};
      const ops = parsed.searchable === false ? [] : finalizeFileOps(parsed.fileOps || [], session.cwd);
      return { meta: this._fileMeta(session), ops, onError: error => diagnostics.push(`${parsed.key}: 文件库写入失败：${error.message}`) };
    } catch (error) {
      diagnostics.push(`${parsed.key}: 文件库写入失败：${error.message}`);
      return null;
    }
  }

  // 一个来源单独补写文件操作（旧库补抽：会话正文没变，只写文件表）。失败只记诊断，不影响会话索引。
  _indexFileOps(parsed, diagnostics) {
    if (!parsed || !parsed.key) return 0;
    try {
      const session = parsed.session || {};
      const ops = parsed.searchable === false ? [] : finalizeFileOps(parsed.fileOps || [], session.cwd);
      this.index.writeFileOps(parsed.key, this._fileMeta(session), ops);
      return ops.length;
    } catch (error) {
      diagnostics.push(`${parsed.key}: 文件库写入失败：${error.message}`);
      return 0;
    }
  }

  // ACP 卡片会话的历史库：签名变了的才读，库没了的连同文件操作一起清掉。
  async _refreshAcpFileOps(snapshot, diagnostics, onProgress) {
    const dir = this.options.acpHistoryDir;
    // 没带会话快照的刷新认不出历史库属于哪个会话，这一轮不碰（否则签名来回变，每轮都重读）。
    if (!dir || !Array.isArray(snapshot && snapshot.sessions)) return { changed: 0, removed: 0 };
    const store = this.index.filelib;
    const known = store.fileSourceStates();
    const listed = dir ? filelibAcp.listAcpHistorySources(dir, snapshot && snapshot.sessions) : [];
    const present = new Set(listed.map(item => item.key));
    const gone = [...known.keys()].filter(key => key.startsWith('acp:') && !present.has(key));
    // 目录整个读不到（网络盘断开等）时不清，免得一断网文件库就空一块。
    if (gone.length && dir && fs.existsSync(dir)) store.removeFileSources(gone);
    const changed = listed.filter(item => {
      const previous = known.get(item.key);
      return !previous || previous.signature !== item.signature || previous.filesVersion < FILES_VERSION;
    });
    let done = 0;
    for (const item of changed) {
      try {
        const read = filelibAcp.readAcpFileOps(item.file);
        const hub = item.hubSession || null;
        const hubId = hub ? String(hub.hubId || hub.id || '') : '';
        const provider = hub ? providerForHubSession(hub) : String(read.kind || 'acp').replace(/-resume$/, '');
        const session = {
          key: hubId ? `hub:${hubId}` : item.key, hubSessionId: hubId || null,
          title: (hub && hub.title) || null, provider,
          model: (hub && ((hub.currentModel && hub.currentModel.id) || hub.model)) || null,
        };
        const ops = finalizeFileOps(read.ops, (hub && hub.cwd) || read.cwd);
        this.index.db.exec('BEGIN IMMEDIATE');
        try {
          store.setFileSource(item.key, item.signature);
          store.replaceSourceOps(item.key, this._fileMeta(session), ops);
          this.index.db.exec('COMMIT');
        } catch (error) { try { this.index.db.exec('ROLLBACK'); } catch {} throw error; }
      } catch (error) {
        diagnostics.push(`${item.file}: ACP 文件记录读取失败：${error.message}`);
      }
      done += 1;
      if (onProgress && (done % 8 === 0 || done === changed.length)) onProgress(done, changed.length);
      await new Promise(resolve => setImmediate(resolve));
    }
    return { changed: changed.length, removed: gone.length };
  }

  /** 文件库的状态（给界面显示「正在建立 · 已可搜 N 个」）。 */
  filelibState() {
    const status = this.statusValue || {};
    const fl = status.filelib || {};
    // 旧库待补抽文件（_fileBackfillPending）和没建过索引一样：还不能说「就绪」。
    const notReady = !status.ready || this._fileBackfillPending;
    let state = 'ready';
    if (fl.state === 'building' || (notReady && (status.refreshing || this.refreshPromise))) state = 'building';
    else if (!status.ready && status.phase === 'error') state = 'error';
    else if (notReady) state = 'idle';
    return {
      state, done: Number(fl.done) || 0, total: Number(fl.total) || 0,
      searchable: this._filelibSearchable(),
      ...(state === 'error' && status.lastError ? { reason: String(status.lastError).slice(0, 200) } : {}),
    };
  }

  // 用户打开文件库或统一搜索：还没建过索引就立刻开始建（不等闲置），建过的按 TTL 顺手增量。
  _kickFromUser(snapshot) {
    if (snapshot === null || snapshot === undefined) return;
    // 后台补抽的一轮正在跑：记下用户要用，这一轮结束后立刻把剩下的一次补完。
    if (this.refreshPromise) { if (this._fileBackfillPending) { this._backfillAllRequested = true; this._backfillSnapshot = snapshot; } return; }
    const due = !this.statusValue.ready || this._fileBackfillPending || Date.now() - this.lastRefreshAt >= this.options.refreshTtlMs;
    if (!due) return;
    // 没建过索引或旧库待补抽：首帧就报「索引建立中」，不先吐一帧「就绪 · 0 个」或「排队中」。
    const firstBuild = !this.statusValue.ready || this._fileBackfillPending;
    if (firstBuild) this.statusValue = { ...this.statusValue, filelib: { ...(this.statusValue.filelib || {}), state: 'building' } };
    setImmediate(() => {
      this.refresh(snapshot, { force: false, fileBackfillAll: true }).catch(() => {}).finally(() => {
        // 刷新失败或没拿到写锁：别让文件库一直停在「建立中」，下次打开再踢。
        const fl = this.statusValue.filelib || {};
        if (firstBuild && fl.state === 'building' && !this.refreshPromise && !this.statusValue.refreshing) {
          this.statusValue = { ...this.statusValue, filelib: { ...fl, state: this._fileBackfillPending ? 'idle' : 'ready' } };
        }
      });
    });
  }

  /** 文件库请求：list / history / pin / open / add-pins / state。 */
  filelib(op, request = {}, snapshot = null) {
    const store = this.index.filelib;
    if (op === 'list' || op === 'state') this._kickFromUser(snapshot);
    if (op === 'state') return { ok: true, index: this.filelibState() };
    if (op === 'list') return { ...store.list(request), index: this.filelibState() };
    if (op === 'history') return { ok: true, entries: store.history(request.path) };
    if (op === 'pin') {
      const result = store.setPinned(request.path, request.pinned !== false);
      this._saveUserStateSoon();
      return { ok: true, ...result };
    }
    if (op === 'add-pins') {
      const paths = Array.isArray(request.paths) ? request.paths.slice(0, 200) : [];
      const added = []; const errors = [];
      // 最多 200 条一个事务提交，不逐条落盘。
      this.index.db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of paths) {
          try { added.push(store.setPinned(item, true).path); } catch (error) { errors.push({ path: String(item || ''), error: error.message }); }
        }
        this.index.db.exec('COMMIT');
      } catch (error) { try { this.index.db.exec('ROLLBACK'); } catch {} throw error; }
      this._saveUserStateSoon();
      return { ok: errors.length === 0 || added.length > 0, added, errors };
    }
    if (op === 'open') {
      const openCount = store.recordOpen(request.path);
      this._saveUserStateSoon();
      return { ok: true, openCount };
    }
    throw new Error(`未知的文件库操作：${op}`);
  }

  _saveUserStateSoon(delayMs = 800) {
    if (!this.options.filelibUserStatePath || this._userStateTimer) return;
    this._userStateTimer = setTimeout(() => { this._userStateTimer = null; this._saveUserState(); }, delayMs);
    this._userStateTimer.unref?.();
  }

  _saveUserState() {
    const file = this.options.filelibUserStatePath;
    if (!file || !this.index.db) return;
    try {
      const body = JSON.stringify({ version: USER_STATE_VERSION, savedAt: Date.now(), files: this.index.filelib.userState() });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, body, 'utf8');
      fs.renameSync(temp, file);
    } catch (error) { console.warn('[filelib] 固定记录备份失败:', error && error.message); }
  }

  _restoreUserState() {
    const file = this.options.filelibUserStatePath;
    if (!file) return;
    try {
      if (this.index.filelib.hasUserState()) return;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!saved || saved.version !== USER_STATE_VERSION) return;
      this.index.db.exec('BEGIN IMMEDIATE');
      try { this.index.filelib.restoreUserState(saved.files); this.index.db.exec('COMMIT'); }
      catch (error) { try { this.index.db.exec('ROLLBACK'); } catch {} throw error; }
    } catch (error) {
      if (error && error.code !== 'ENOENT') console.warn('[filelib] 固定记录找回失败:', error.message);
    }
  }

  _emit(patch = {}) {
    this.statusValue = { ...this.statusValue, ...patch, index: patch.index || this.index.getStats() };
    try { this.emitStatus({ ...this.statusValue }); } catch {}
  }

  _dynamicOptions(snapshot = {}) {
    const codexRoots = new Set(this.options.codexRoots.map(normalizePath).filter(Boolean));
    const originalByNormalized = new Map(this.options.codexRoots.map(root => [normalizePath(root), root]));
    for (const session of (Array.isArray(snapshot.sessions) ? snapshot.sessions : [])) {
      const root = session && session.codexSessionsRoot;
      const normalized = normalizePath(root);
      if (!normalized) continue;
      codexRoots.add(normalized);
      originalByNormalized.set(normalized, root);
    }
    return {
      ...this.options,
      codexRoots: [...codexRoots].map(key => originalByNormalized.get(key) || key),
    };
  }

  _readLegacyShard(shardDir, fileName) {
    const safeName = path.basename(String(fileName || ''));
    if (!safeName || safeName !== fileName) throw new Error(`非法旧索引分片名: ${fileName}`);
    const filePath = path.join(shardDir, safeName);
    const stat = fs.statSync(filePath);
    if (stat.size > 16 * 1024 * 1024) throw new Error(`旧索引分片过大: ${safeName}`);
    const raw = zlib.gunzipSync(fs.readFileSync(filePath), { maxOutputLength: 12 * 1024 * 1024 });
    return JSON.parse(raw.toString('utf8'));
  }

  async _migrateLegacyCache(allowedKeys) {
    const cachePath = this.options.cachePath;
    if (!cachePath || !fs.existsSync(cachePath)) return [];
    if (Number(this.index.getMeta('legacyCacheMigrationVersion', 0)) >= 3) return [];
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch (error) {
      return [`旧索引清单读取失败: ${error.message}`];
    }
    if (!manifest || manifest.version !== 2 || !Array.isArray(manifest.entries)) return [];
    const shardDir = `${cachePath}.sources`;
    const eligibleEntries = allowedKeys instanceof Set
      ? manifest.entries.filter(entry => entry && allowedKeys.has(entry.key))
      : manifest.entries;
    const entries = eligibleEntries.slice(0, this.options.maxSources);
    const diagnostics = [];
    const existing = this.index.getSourceStates();
    let migrated = 0;
    let reused = 0;
    let processed = 0;
    this._emit({
      phase: 'migrating_legacy_cache', refreshing: true,
      totalSources: entries.length, indexedSources: 0,
    });
    for (const entry of entries) {
      if (!entry || !entry.key || !Array.isArray(entry.files) || !entry.files.length) continue;
      const previous = existing.get(entry.key);
      if (previous && previous.signature === entry.signature) {
        reused += 1;
      } else {
        try {
          const firstPart = this._readLegacyShard(shardDir, entry.files[0]);
          if (!firstPart || !firstPart.source) throw new Error('分片缺少 source 元数据');
          const { docs: _ignoredDocs, ...sourceMeta } = firstPart.source;
          const source = {
            ...sourceMeta,
            key: entry.key,
            signature: String(entry.signature || sourceMeta.signature || ''),
            stale: entry.stale === true,
          };
          let chars = 0;
          let truncated = false;
          const self = this;
          function* chunks() {
            for (let fileIndex = 0; fileIndex < entry.files.length; fileIndex += 1) {
              const part = fileIndex === 0 ? firstPart : self._readLegacyShard(shardDir, entry.files[fileIndex]);
              const clipped = [];
              for (const doc of (Array.isArray(part && part.docs) ? part.docs : [])) {
                if (doc && doc.scope === 'title') continue;
                const remaining = self.options.maxSourceChars - chars;
                if (remaining <= 0) { truncated = true; break; }
                const rawText = String(doc && doc.text || '');
                if (!rawText) continue;
                const limit = Math.min(self.options.maxDocChars, remaining);
                const text = rawText.length > limit ? rawText.slice(0, limit) : rawText;
                if (text.length < rawText.length) truncated = true;
                clipped.push({ ...doc, text });
                chars += text.length;
              }
              if (clipped.length) yield clipped;
              if (chars >= self.options.maxSourceChars) {
                if (fileIndex + 1 < entry.files.length) truncated = true;
                break;
              }
            }
          }
          this.index.replaceSourceChunks(source, chunks());
          if (truncated) this.index.markSourceStale(entry.key, source.signature);
          migrated += 1;
        } catch (error) {
          diagnostics.push(`${entry.key}: ${error.message}`);
        }
      }
      processed += 1;
      if (processed % 8 === 0 || processed === entries.length) {
        this._emit({
          phase: 'migrating_legacy_cache', refreshing: true,
          totalSources: entries.length, indexedSources: processed,
          parsedSources: migrated, reusedSources: reused,
          sourceErrors: diagnostics.slice(0, 8),
        });
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    if (eligibleEntries.length > entries.length) {
      diagnostics.push(`旧索引迁移仅处理前 ${entries.length}/${eligibleEntries.length} 个可用来源`);
    }
    this.index.setMeta('legacyCacheMigrationVersion', 3);
    this.index.setMeta('legacyCacheMigratedAt', Date.now());
    return diagnostics;
  }

  async _refreshInWorker(snapshot, options) {
    if (this.refreshPromise) return this.refreshPromise;
    if (!this.writer) {
      const leaseToken=randomUUID();
      this.writerLeaseToken=leaseToken;
      const writer = new Worker(path.join(__dirname, 'session-search-refresh-worker.js'), {workerData:{...this.writerOptions,writerLeaseToken:leaseToken}});
      this.writer = writer;
      writer.on('message', message => {
        this.index.statsCache = null;
        this._scheduleCatalogSync();
        if(message.type === 'status') {this.statusValue={...this.statusValue,...message.status};this.emitStatus({...this.statusValue});return;}
        const pending=this.writerRequest;
        if(!pending || message.id!==pending.id) return;
        this.writerRequest=null;
        if(message.error) pending.reject(new Error(message.error));
        else {
          this.lastRefreshAt=message.result.lastRefreshAt||this.lastRefreshAt;
          // 写线程跑完一趟完整刷新（不是没拿到写锁就返回）：旧库补抽已在线程里做完，主线程这边也清掉。
          if(message.result.phase!=='waiting_writer') {this._fileBackfillPending=Number(message.result.fileBackfillRemaining)>0;this._scheduleBackfillContinuation();}
          this.statusValue={...this.statusValue,...message.result};
          pending.resolve({...this.statusValue});
        }
      });
      const fail=error=>{
        if(this.writer!==writer) return;
        this.writer=null;
        // A failed thread leaves its parent PID alive. Release only this
        // thread's token, otherwise the next writer would wait forever.
        try {this.index.releaseWriterLease(leaseToken);} catch(leaseError) {console.warn('[session-search] failed writer lease cleanup:',leaseError.message);}
        this._emit({phase:this.statusValue.ready?'ready_with_errors':'error',refreshing:false,lastError:error.message});
        if(this.writerRequest) {this.writerRequest.reject(error);this.writerRequest=null;}
      };
      writer.on('error',fail);
      writer.on('exit',code=>{if(this.writer===writer) fail(new Error(`后台索引线程退出 (${code})`));});
    }
    this.refreshPromise=new Promise((resolve,reject)=>{
      const id=Date.now()+Math.random();this.writerRequest={id,resolve,reject};
      this.writer.postMessage({id,type:'refresh',snapshot,options});
    }).finally(()=>{this.refreshPromise=null;});
    return this.refreshPromise;
  }

  // 写线程提交后把内存目录的增量同步提前做掉（合并 300ms 内的多次提交），搜索路径上就只剩
  // 「没有变化」的两次 PRAGMA 读取。
  _scheduleCatalogSync(delayMs = 300) {
    if (!this._queryCatalog || this._catalogTimer) return;
    this._catalogTimer = setTimeout(() => {
      this._catalogTimer = null;
      try { this.index.queryStore?.syncCatalog(); } catch { /* 搜索时会再同步 */ }
    }, delayMs);
    this._catalogTimer.unref?.();
  }

  async refresh(snapshot = {}, { force = false, immediate = false, fileBackfillAll = false } = {}) {
    if (snapshot !== null && snapshot !== undefined) this._backfillSnapshot = snapshot;
    // 用户踢的「一次补完」撞上正在跑的普通刷新时，记下来，等这一轮结束后接着补完（不被吞掉）。
    if (fileBackfillAll && this.refreshPromise && this._fileBackfillPending) this._backfillAllRequested = true;
    if(this.backgroundWriter) return this._refreshInWorker(snapshot,{force,immediate,fileBackfillAll});
    if (this.refreshPromise) return this.refreshPromise;
    if (!force && !immediate && this.statusValue.ready && !this._fileBackfillPending && Date.now() - this.lastRefreshAt < this.options.refreshTtlMs) {
      return { ...this.statusValue };
    }
    // 已经有可用索引时，这一趟本质是「增量体检」：绝大多数来源的 signature 没变，
    //   会被原样复用，用户的检索能力一秒都没缺失。此时**不要**先把状态翻成
    //   refreshing —— 前端一看见 refreshing 就显示「正在建立本地索引 · 0/N」并禁用按钮。
    //   TTL 只有 10s，于是用户每次打开搜索面板都撞见这句话，得出「每次打开都要索引半天」
    //   的结论，而实际上索引是持久化且增量的，真正要重建的往往是 0 个来源。
    //   真有活要干时，下面统计出待解析数量再翻状态，那时候的进度条才是诚实的。
    const silentRescan = !force && this.statusValue.ready === true;
    this.refreshPromise = (async () => {
      const lease=this.index.acquireWriterLease(this.writerLeaseToken || undefined);
      if(!lease) {this._emit({phase:'waiting_writer',refreshing:false,lastError:null});return {...this.statusValue};}
      try {
      const previousStats=this.index.getStats();
      this._emit(silentRescan
        ? { phase: 'rescanning', lastError: null, sourceErrors: [] }
        : { phase: 'discovering', refreshing: true, lastError: null, sourceErrors: [] });
      if (force) { this._sourceMetaCache.clear(); this._appendScanCache.clear(); }
      const collected = collectSourceDescriptors(this._dynamicOptions(snapshot), snapshot, this._sourceMetaCache);
      const descriptors = [...(collected.descriptors || [])]
        .sort((left, right) => Number(right && right.mtime || 0) - Number(left && left.mtime || 0))
        .slice(0, this.options.maxSources);
      const migrationDiagnostics = await this._migrateLegacyCache(new Set(descriptors.map(descriptor => descriptor.key)));
      const diagnostics = [...migrationDiagnostics, ...(collected.diagnostics || [])];
      if ((collected.descriptors || []).length > descriptors.length) {
        diagnostics.push(`仅索引最近 ${descriptors.length}/${collected.descriptors.length} 个 transcript source`);
      }
      const sourceStates = this.index.getSourceStates();
      const activeKeys = new Set();
      let parsedSources = 0;
      let reusedSources = 0;
      let staleSources = diagnostics.length;
      let indexedChars = 0;
      let completed = 0;
      let processedChanges = 0;
      const reusable = (descriptor, previous) => {
        const retry=this.retryState.get(descriptor.key);
        if(!force && retry?.signature===descriptor.signature && retry.nextAt>Date.now()) return true;
        return !force && previous && previous.signature===descriptor.signature && !(descriptor.type==='codex' && previous.stale)
          // A missing chat log is regenerated; stale fallbacks never had one.
          && (previous.stale || this._transcriptPresent(descriptor.key));
      };
      // 先数清楚这一趟到底有多少来源真的要重新解析（signature 变了或之前失败过）。
      //   进度条按「要干的活」算，而不是按「扫过的目录数」算 —— 后者永远是 4000+，
      //   看上去像在从零重建，实际上可能一个都不用动。
      const pendingSources = descriptors.reduce((count, descriptor) => {
        const previous = sourceStates.get(descriptor.key) || null;
        return reusable(descriptor,previous) ? count : count + 1;
      }, 0);
      // 文件库：签名没变、但还没按当前规则抽过文件操作的来源（升级前建的旧库），只补抽文件，不重写会话正文。
      const needsFileBackfill = (descriptor, previous) => FILE_SOURCE_TYPES.has(descriptor.type)
        && !!previous && !previous.stale && (previous.filesVersion || 0) < FILES_VERSION;
      const fileBackfill = [];
      const filelibTotal = pendingSources + descriptors.reduce((count, descriptor) => {
        const previous = sourceStates.get(descriptor.key) || null;
        return reusable(descriptor, previous) && needsFileBackfill(descriptor, previous) ? count + 1 : count;
      }, 0);
      let filelibDone = 0;
      const filelibProgress = (extra = {}) => ({ filelib: { state: 'building', done: filelibDone, total: filelibTotal, searchable: this._filelibSearchable(), ...extra } });
      if (filelibTotal) this._emit(filelibProgress());
      const announceProgress = !(silentRescan && pendingSources === 0);
      const progressTotal = pendingSources;
      if (!announceProgress) {
        // 纯体检：没有任何来源需要重解析。全程不打扰用户，状态保持 ready。
        this._emit({ phase: 'ready', totalSources: descriptors.length, indexedSources: descriptors.length });
      } else {
        this._emit({ refreshing: true, totalSources: progressTotal, indexedSources: 0, sourcesDiscovered:descriptors.length, sourcesPending:pendingSources, sourcesProcessed:0 });
      }

      for (const descriptor of descriptors) {
        const previous = sourceStates.get(descriptor.key) || null;
        if (reusable(descriptor,previous)) {
          activeKeys.add(descriptor.key);
          reusedSources += 1;
          if (previous.stale) staleSources += 1;
          if (needsFileBackfill(descriptor, previous)) fileBackfill.push(descriptor);
        } else {
          processedChanges += 1;
          filelibDone += 1;
          try {
            const stat = fs.statSync(descriptor.filePath);
            // Codex and Claude are streamed and skip binary/tool-output rows, so
            // file size does not bound their memory; keep their full dialogue.
            const streamed = descriptor.type === 'codex' || descriptor.type === 'claude';
            if (!streamed && stat.size > this.options.maxFileBytes) {
              diagnostics.push(`${descriptor.filePath}: 文件过大，保留标题但跳过全文`);
              staleSources += 1;
              if (previous) this.index.markSourceStale(descriptor.key, descriptor.signature);
              else this.index.replaceSource(titleOnlySourceFromDescriptor(descriptor, { stale: true }));
              activeKeys.add(descriptor.key);
            } else {
              const parsed = parseSourceDescriptor(descriptor, collected.maps, { scanCache: this._appendScanCache });
              const limited = clipSource(parsed, {
                ...this.options,
                preserveAll: streamed,
              });
              this.index.replaceSource(limited.source, FILE_SOURCE_TYPES.has(descriptor.type) ? this._fileWriteFor(parsed, diagnostics) : null);
              this._writeTranscript(parsed, diagnostics);
              activeKeys.add(descriptor.key);
              parsedSources += 1;
              indexedChars += limited.chars;
              if (limited.truncated) staleSources += 1;
              this.retryState.delete(descriptor.key);
            }
          } catch (error) {
            staleSources += 1;
            diagnostics.push(`${descriptor.filePath || descriptor.key}: ${error.message}`);
            const retrySignature = `parse-error:${descriptor.signature}`;
            if (previous) this.index.markSourceStale(descriptor.key, retrySignature);
            else this.index.replaceSource(titleOnlySourceFromDescriptor(descriptor, { signature: retrySignature, stale: true }));
            activeKeys.add(descriptor.key);
            const attempts=(this.retryState.get(descriptor.key)?.attempts||0)+1;
            this.retryState.set(descriptor.key,{signature:descriptor.signature,attempts,nextAt:Date.now()+Math.min(300000,2000*2**Math.min(attempts,7))});
          }
        }
        completed += 1;
        // 状态推送仍然按 4 个一批（别把 IPC 刷爆），但**每一个来源都要让出事件循环**。
        // 以前 4 个才让一次：子进程是单线程的，一次搜索/状态请求最坏要等 4 个来源
        // 解析完，而大 Codex rollout 单个就要几百毫秒 —— 这就是重建索引时弹窗
        // 「卡顿」的直接原因。让出一次的成本是一个宏任务，2400 个来源可以忽略。
        // 静默体检（没有任何来源要重解析）时一个进度都不推：推了前端就会画进度条，
        // 又变回「看起来在重建索引」。有真活干时照常推。
        if (announceProgress && (completed % 4 === 0 || completed === descriptors.length)) {
          this._emit({
            ...(filelibTotal ? filelibProgress() : {}),
            phase: 'indexing', totalSources: progressTotal, indexedSources: processedChanges,
            sourcesDiscovered:descriptors.length, sourcesPending:Math.max(0,pendingSources-processedChanges), sourcesProcessed:processedChanges,
            parsedSources, reusedSources, staleSources, sourceErrors: diagnostics.slice(0, 8),
          });
        }
        await new Promise(resolve => setImmediate(resolve));
      }

      // 文件库补抽（升级前的旧库）：最近的会话先抽，边抽边能搜；只解析、只写文件表。
      // 后台这一轮最多做 fileBackfillBudgetMs，剩下的留给下一轮（隔 fileBackfillIntervalMs 自动续上）；
      // 用户打开文件库或统一搜索踢起来的这一轮（fileBackfillAll）一次做完。
      const backfillStarted = Date.now();
      let fileBackfillRemaining = 0;
      for (const descriptor of fileBackfill) {
        // 每轮至少做一个，免得预算太小时原地打转。
        if (!fileBackfillAll && descriptor !== fileBackfill[0] && Date.now() - backfillStarted >= this.options.fileBackfillBudgetMs) {
          fileBackfillRemaining = fileBackfill.length - fileBackfill.indexOf(descriptor);
          break;
        }
        try {
          const parsed = parseSourceDescriptor(descriptor, collected.maps, { scanCache: this._appendScanCache });
          this._indexFileOps(parsed, diagnostics);
        } catch (error) {
          // 解析不了的旧来源：记一次已处理，下次签名变了再随正常解析补上，不反复重试。
          try { this.index.writeFileOps(descriptor.key, {}, []); } catch {}
          diagnostics.push(`${descriptor.filePath || descriptor.key}: 文件库补抽失败：${error.message}`);
        }
        filelibDone += 1;
        if (filelibDone % 4 === 0 || filelibDone === filelibTotal) this._emit(filelibProgress());
        await new Promise(resolve => setImmediate(resolve));
      }
      let acpFiles = { changed: 0, removed: 0 };
      try {
        acpFiles = await this._refreshAcpFileOps(snapshot, diagnostics, (done, total) => this._emit(filelibProgress({ acpDone: done, acpTotal: total })));
      } catch (error) {
        diagnostics.push(`ACP 文件记录：${error.message}`);
      }

      // Plan transcript representation without deleting fallback titles first.
      // Pruning here used to delete/reinsert every unchanged Hub title on each
      // refresh; simply removing that prune would let a fallback hide itself.
      const persistedPaths=this.index.db.prepare('SELECT transcript_path FROM sessions WHERE transcript_path IS NOT NULL').all().map(row=>normalizePath(row.transcript_path));
      const discoveryOptions=this._dynamicOptions(snapshot);
      const missingRoots=[...discoveryOptions.claudeRoots,...discoveryOptions.codexRoots,...discoveryOptions.kimiRoots,...discoveryOptions.geminiRoots,discoveryOptions.meetingDir]
        .filter(root=>root && !fs.existsSync(root) && persistedPaths.some(file=>file.startsWith(normalizePath(root).replace(/\/+$/,'')+'/')));
      if(missingRoots.length) {diagnostics.push(`来源目录暂不可达，保留已有记录：${missingRoots.join(', ')}`);staleSources+=missingRoots.length;}
      const discoveryComplete=!diagnostics.length && (collected.descriptors||[]).length===descriptors.length;
      const representedSourceKeys = new Set(activeKeys);
      if (!discoveryComplete) {
        for (const [key, previous] of sourceStates) {
          activeKeys.add(key);
          if (!isMetadataOnlySignature(previous.signature)) representedSourceKeys.add(key);
        }
      }
      const represented = this.index.getRepresentedIds(representedSourceKeys);
      const currentSignatures = this.index.getSourceSignatures();
      let metadataChanges=0;
      for (const source of titleOnlySources(collected.maps, represented.hubIds, represented.meetingIds)) {
        const limited = clipSource(source, this.options);
        if (force || currentSignatures.get(source.key) !== source.signature) {this.index.replaceSource(limited.source);metadataChanges++;}
        activeKeys.add(source.key);
      }
      this.index.pruneSources(activeKeys);
      try {
        this.index.db.exec('BEGIN IMMEDIATE');
        try { this.index.filelib.pruneOrphanOps(); this.index.db.exec('COMMIT'); }
        catch (error) { try { this.index.db.exec('ROLLBACK'); } catch {} throw error; }
      } catch (error) {
        console.warn('[session-search] filelib prune failed:', error && error.message);
      }
      // CJK 短词辅助索引的回填（2026-09-05）：每轮 refresh 后推进一段。
      //   刻意不一次性跑完 —— 子进程是单线程的，10 万行一口气回填会把搜索卡住几十秒。
      //   给固定预算、游标存库，下一轮接着跑；跑完置位后 1~2 字中文查询才切到索引。
      try {
        const step = this.index.backfillCjkAux({ budgetMs: this.options.cjkAuxBudgetMs });
        if (step && step.processed) {
          this._emit({ cjkAuxReady: this.index.cjkAuxReady(), cjkAuxCursor: step.cursor });
        }
      } catch (error) {
        // 辅助索引是纯加速能力，失败只是回到顺序扫描，绝不该让 refresh 整体失败
        console.warn('[session-search] CJK aux backfill failed:', error && error.message);
      }
      this.lastRefreshAt = Date.now();
      this.index.setMeta('lastRefreshAt', this.lastRefreshAt);
      this._fileBackfillPending = fileBackfillRemaining > 0;
      // 刚重写过大量页，缓存被冲掉了，重新预热短词档。
      // 只在批量重建后做：活跃会话每 10 秒一轮的小增量几乎不动页缓存，而预热要把
      // 三档正文全扫一遍（生产库 2.8GB），每轮都扫就是后台常驻 CPU 与内存的来源之一。
      if (parsedSources + metadataChanges >= PREWARM_AFTER_CHANGED_SOURCES) {
        setImmediate(() => { try { this.index.prewarmShortTermScopes(); } catch { /* 同上 */ } });
      }
      const stats = this.index.getStats();
      if(parsedSources || metadataChanges || stats.sessions!==previousStats.sessions || stats.documents!==previousStats.documents) this.index.setMeta('contentUpdatedAt',Date.now());
      staleSources = Math.max(staleSources, Number(stats.staleSources) || 0);
      this._emit({
        phase: staleSources ? 'ready_with_errors' : 'ready',
        ready: true, refreshing: false,
        totalSources: activeKeys.size, indexedSources: activeKeys.size,
        parsedSources, reusedSources, staleSources,
        sourcesDiscovered:descriptors.length, sourcesPending:0, sourcesProcessed:processedChanges,
        indexedTextChars: indexedChars,
        filelib: { state: fileBackfillRemaining ? 'idle' : 'ready', done: filelibTotal - fileBackfillRemaining, total: filelibTotal, searchable: this._filelibSearchable(), acpChanged: acpFiles.changed },
        fileBackfillRemaining,
        lastRefreshAt: this.lastRefreshAt,
        contentUpdatedAt:Number(this.index.getMeta('contentUpdatedAt',0)) || 0,
        lastError: diagnostics[0] || null,
        sourceErrors: diagnostics.slice(0, 8),
        index: stats,
      });
      this._scheduleBackfillContinuation();
      return { ...this.statusValue };
      } finally {this.index.releaseWriterLease(lease);}
    })().catch(error => {
      this._emit({ phase: this.statusValue.ready ? 'ready_with_errors' : 'error', refreshing: false, lastError: error.message });
      throw error;
    }).finally(() => { this.refreshPromise = null; });
    return this.refreshPromise;
  }

  async search(request = {}, snapshot = {}) {
    // null 表示本次未发送快照，不能当作空集合刷新，否则会丢失 Hub 会话关联。
    const canRefresh = snapshot !== null;
    if (!this.statusValue.ready) {
      // 冷启动：原来这里是 `await this.refresh(...)`，也就是**第一次搜索要等整个索引
      // 建完**（本机 2429 个来源、1.8GB，要几分钟）。用户明确要求「建索引放到后台冷加载，
      // 别让我在搜索时感觉很慢」。
      //
      // 现在改成：立刻用手上已有的索引回答（可能是空的、可能是上次的一部分），
      // 同时在后台把 refresh 踢起来，并用 indexing:true 告诉前端「全文还在建」。
      // 前端此时已经有标题层的即时结果可显示（core/title-index.js）。
      if (canRefresh && !this.refreshPromise) {
        setImmediate(() => { this.refresh(snapshot, { force: false }).catch(() => {}); });
      }
      return {
        ...this.index.search(request),
        refreshing: true,
        indexing: true,
        status: { ...this.statusValue },
      };
    }
    if (canRefresh && (this._fileBackfillPending || Date.now() - this.lastRefreshAt >= this.options.refreshTtlMs) && !this.refreshPromise) {
      // 曾经是 `void this.refresh(...)`。看着像后台刷新，其实不是：refresh() 的函数体
      // 在第一个 await 之前是同步执行的，而那一段正是 collectSourceDescriptors()——
      // 要 readdir/stat 近 2000 个 transcript 并读每个 Codex rollout 的头部，实测 326ms。
      // TTL 只有 10s，所以弹窗闲置一会儿再搜必然先吃这一刀。挪到下一个事件循环，
      // 让本次查询先返回。
      setImmediate(() => { this.refresh(snapshot, { force: false }).catch(() => {}); });
    }
    return { ...this.index.search(request), refreshing: !!this.refreshPromise, status: { ...this.statusValue } };
  }

  preview(request = {}) {
    return this.index.preview(request);
  }

  _transcriptPresent(key) {
    if (!this.options.transcriptDir) return true;
    return fs.existsSync(transcriptMdPath(this.options.transcriptDir, key));
  }

  // The chat log is a derived export: a write failure is reported but never
  // blocks indexing.
  _writeTranscript(source, diagnostics) {
    if (!this.options.transcriptDir) return;
    try { writeTranscriptMarkdown(this.options.transcriptDir, source); }
    catch (error) { diagnostics.push(`${source.key}: 聊天记录 md 写入失败：${error.message}`); }
  }

  transcriptFor(request = {}) {
    if (!this.options.transcriptDir) return null;
    const row = request.key
      ? this.index.db.prepare('SELECT key,source_key,title FROM sessions WHERE key=?').get(String(request.key))
      : this.index.db.prepare('SELECT key,source_key,title FROM sessions WHERE hub_session_id=? ORDER BY updated_at DESC LIMIT 1').get(String(request.hubSessionId || ''));
    if (!row) return null;
    const file = transcriptMdPath(this.options.transcriptDir, row.source_key);
    return { key: row.key, title: row.title, path: file, exists: fs.existsSync(file) };
  }

  status() {
    return { ...this.statusValue };
  }

  // 后台补抽没做完：隔一会儿自动再来一轮（每轮有预算），直到做完。写线程里的引擎不自己续，由主线程统一安排。
  _scheduleBackfillContinuation() {
    if (!this._fileBackfillPending || this.options.writerThread || this._backfillTimer || this._closed) return;
    const snapshot = this._backfillSnapshot;
    if (snapshot === null || snapshot === undefined) return;
    const all = this._backfillAllRequested === true;
    this._backfillTimer = setTimeout(() => {
      this._backfillTimer = null;
      if (this._closed || !this._fileBackfillPending) return;
      if (this.refreshPromise) { Promise.resolve(this.refreshPromise).catch(() => {}).finally(() => this._scheduleBackfillContinuation()); return; }
      this._backfillAllRequested = false;
      this.refresh(snapshot, { force: false, fileBackfillAll: all }).catch(() => {});
    }, all ? 0 : this.options.fileBackfillIntervalMs);
    this._backfillTimer.unref?.();
  }

  close() {
    this._closed = true;
    clearTimeout(this._backfillTimer); this._backfillTimer = null;
    if (this._userStateTimer) { clearTimeout(this._userStateTimer); this._userStateTimer = null; this._saveUserState(); }
    clearTimeout(this._catalogTimer); this._catalogTimer=null; this._queryCatalog=false;
    const writer=this.writer;
    if(writer) {
      return Promise.resolve(this.refreshPromise).catch(error => {
        this._emit({refreshing:false,lastError:error.message});
      }).then(() => {
        if(writer.threadId===-1) return;
        return new Promise((resolve,reject) => {
        this.writer=null;
        writer.once('exit',code => code===0?resolve():reject(new Error(`后台索引关闭失败 (${code})`)));
        writer.once('error',reject);
        writer.postMessage({type:'close'});
        });
      }).finally(() => { this._sourceMetaCache.clear(); this._appendScanCache.clear(); this.index.close(); });
    }
    this._sourceMetaCache.clear();
    this._appendScanCache.clear();
    this.index.close();
  }
}

module.exports = {
  DEFAULT_MAX_DOC_CHARS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_SOURCE_CHARS,
  DEFAULT_MAX_SOURCES,
  SessionSearchEngine,
  clipSource,
  sqlitePathForLegacyCache,
};
