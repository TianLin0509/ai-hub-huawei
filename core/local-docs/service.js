'use strict';
// 本地资料夹 · 主进程服务（core/local-docs/service.js，2026-12-09）。
// 把用户加进来的 1–5 个工作资料夹建成全文索引，给界面试搜，也通过本机回环接口给会话里的 local_docs MCP 用。
// 架构与 core/onebox-mcp/service.js 同构：127.0.0.1 随机端口 + 每会话 48 位随机通行证（timingSafeEqual 鉴权）。
// 怠速零开销：
//   - 没有启用中的资料夹：不起本机接口、不给会话挂 MCP；资料夹删空或全关时立刻关掉接口；
//   - 索引库只在建索引 / 检索时打开，空闲 30 秒关闭；解析器和 SQLite 都是第一次用到时才加载；
//   - 没有 setInterval、没有 fs.watch：增量更新只在用户点「添加 / 更新」或会话检索时距上次扫描超过 5 分钟才做。
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const policy = require('./policy');
const { foldersFile, DIR_NAME, hasActiveFolders, invalidateActiveCache } = require('./gate');

const MCP_NAME = 'local_docs';
const RESCAN_MS = 5 * 60 * 1000;
const MAP_MAX = 500;
const MAX_BODY = 64 * 1024;
const RATE_MAX = 120;
const RATE_WINDOW_MS = 10 * 60 * 1000;

// 与 core/onebox-mcp/service.js 的 eligibleSession 对齐：普通 Claude / CodeAgent / Codex / DSH / Gemini 等 ACP 会话；
// 带 purpose（后台用途）、群聊、自治、访客、远端 CodeAgent 的特殊会话不挂。
function eligibleSession({ kind, opts = {} } = {}, kinds = null) {
  if (!opts || opts.purpose || opts.meetingId || opts.autonomous || opts.visitorAccess || opts.codeagentRemote) return false;
  const base = String(kind || '').replace(/-resume$/, '');
  if (base === 'claude' || base === 'deepseek-legacy') return true;
  try { if (require('../acp-profiles').isAcpKind(base)) return true; } catch { /* 无 ACP 外壳 */ }
  try { if (require('../deepseek-claude-profile').isDeepSeekClaudeKind(base)) return true; } catch { /* 无该外壳 */ }
  try {
    const k = kinds || require('../ai-kinds');
    return !!(k.isCodeAgentKind?.(base) || k.isCodexCliKind?.(base));
  } catch { return false; }
}

function atomicWrite(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.renameSync(tmp, file); }
  catch (error) { try { fs.rmSync(tmp, { force: true }); } catch { /* 无害 */ } throw error; }
}

class LocalDocsService {
  constructor({ dataDir, logger = console, nodeExecutable = process.execPath, now = () => Date.now(), onProgress = null, idleMs, indexFactory = null } = {}) {
    if (!dataDir) throw new Error('缺少 Hub 数据目录');
    this.dataDir = dataDir;
    this.dir = path.join(dataDir, DIR_NAME);
    this.file = foldersFile(dataDir);
    this.dbFile = path.join(this.dir, 'index.sqlite');
    this.endpointFile = path.join(this.dir, 'endpoint.json');
    this.logger = logger;
    this.nodeExecutable = nodeExecutable;
    this.now = now;
    this.onProgress = onProgress;
    this.idleMs = idleMs;
    this.indexFactory = indexFactory;
    this.index = null;
    this.server = null;
    this.bridgeUrl = '';
    this.bridgeStarting = null;
    this.passes = new Map();
    this.calls = new Map();
    this.mcpFile = '';
    this.syncChain = Promise.resolve();
    this.syncing = null;
    this.lastScanAt = 0;
  }

  log(line) { try { this.logger?.log?.(`[local-docs] ${line}`); } catch { /* 无害 */ } }

  // ---------- 资料夹配置 ----------
  readConfig() {
    try {
      const cfg = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { version: 1, folders: Array.isArray(cfg.folders) ? cfg.folders.filter(f => f && f.id && f.path) : [] };
    } catch { return { version: 1, folders: [] }; }
  }
  writeConfig(cfg) {
    atomicWrite(this.file, JSON.stringify({ version: 1, folders: cfg.folders }, null, 2));
    invalidateActiveCache();   // 不靠 mtime 判断，写完立刻让门面重读
  }
  folders() { return this.readConfig().folders; }
  activeFolders() { return this.folders().filter(f => f.enabled !== false); }
  hasActiveFolders() { return hasActiveFolders(this.dataDir); }   // 带 mtime 缓存，新建会话时只多一次 stat

  getIndex() {
    if (!this.index) {
      this.index = this.indexFactory
        ? this.indexFactory({ dbFile: this.dbFile })
        : new (require('./indexer').LocalDocsIndex)({ dbFile: this.dbFile, logger: this.logger, hubDataDir: this.dataDir, ...(this.idleMs ? { idleMs: this.idleMs } : {}) });
    }
    return this.index;
  }

  snapshot() {
    const folders = this.folders().map(f => ({
      id: f.id, name: f.name, path: f.path, enabled: f.enabled !== false, addedAt: f.addedAt || 0, lastIndexedAt: f.lastIndexedAt || 0,
      stats: f.stats || { docs: 0, byExt: {} }, missing: !fs.existsSync(f.path),
    }));
    let indexBytes = 0;
    try { indexBytes = fs.statSync(this.dbFile).size; } catch { indexBytes = 0; }
    return {
      folders,
      active: folders.filter(f => f.enabled).length,
      totalDocs: folders.reduce((n, f) => n + (Number(f.stats?.docs) || 0), 0),
      limits: policy.LIMITS,
      supported: policy.SUPPORTED_EXTS,
      bridge: !!this.bridgeUrl,
      dbOpen: !!this.index?.isOpen(),
      indexBytes,
      syncing: !!this.syncing,
    };
  }

  async addFolder(dir) {
    const cfg = this.readConfig();
    const real = policy.checkNewFolder(dir, { hubDataDir: this.dataDir, existing: cfg.folders });
    const folder = { id: randomBytes(4).toString('hex'), path: real, name: path.basename(real) || real, enabled: true, addedAt: this.now() };
    cfg.folders.push(folder);
    this.writeConfig(cfg);
    this.afterConfigChange();
    await this.sync();
    return this.snapshot();
  }

  async removeFolder(id) {
    const cfg = this.readConfig();
    const folder = cfg.folders.find(f => f.id === id);
    if (!folder) throw new Error('这个资料夹已经不在列表里');
    cfg.folders = cfg.folders.filter(f => f.id !== id);
    this.writeConfig(cfg);
    if (!this.hasActiveFolders()) this.closeBridge();   // 先撤接口，不让会话再查
    // 只删索引，绝不碰用户原文件夹；还剩别的资料夹才需要逐条删，删空了直接删掉整个索引文件
    await this.syncChain.catch(() => {});
    if (cfg.folders.length) await this.getIndex().removeFolder(id);
    this.afterConfigChange();
    return this.snapshot();
  }

  async setEnabled(id, enabled) {
    const cfg = this.readConfig();
    const folder = cfg.folders.find(f => f.id === id);
    if (!folder) throw new Error('这个资料夹已经不在列表里');
    folder.enabled = enabled !== false;
    this.writeConfig(cfg);
    this.afterConfigChange();
    if (folder.enabled && !folder.lastIndexedAt) await this.sync();
    return this.snapshot();
  }

  // 启用资料夹从 0 变 ≥1 时起本机接口；变回 0 时立刻关掉
  // 全关时同时关掉索引库；资料夹删空时连索引文件一起删
  afterConfigChange() {
    if (this.hasActiveFolders()) { this.ensureBridge().catch(error => this.log(`本机接口未启动：${error.message}`)); return; }
    this.closeBridge();
    this.index?.closeDb();
    if (!this.folders().length && !this.index?.isOpen()) {
      for (const f of [this.dbFile, this.dbFile + '-journal', this.dbFile + '-wal', this.dbFile + '-shm']) {
        try { fs.rmSync(f, { force: true }); } catch { /* 下次再删 */ }
      }
    }
  }

  // ---------- 增量同步（串行） ----------
  sync() {
    const run = async () => {
      const cfg = this.readConfig();
      const result = await this.getIndex().sync(cfg.folders, { onProgress: p => { try { this.onProgress?.(p); } catch { /* 无害 */ } } });
      // 同步期间用户可能删了或关了某个资料夹：按最新配置回写统计
      const latest = this.readConfig();
      for (const f of latest.folders) {
        const r = result.folders[f.id];
        if (!r) continue;
        f.stats = { docs: r.docs, byExt: r.byExt, unreadable: r.unreadable, skippedLarge: r.skippedLarge, skippedLargeCount: r.skippedLargeCount, capped: r.capped, unsafe: r.unsafe || '', failed: r.failed };
        f.lastIndexedAt = this.now();
      }
      this.writeConfig(latest);
      this.lastScanAt = this.now();
      this.log(`增量更新完成：${Object.values(result.folders).reduce((n, r) => n + r.changed, 0)} 个文件变动，用时 ${result.tookMs} ms`);
      return result;
    };
    const p = this.syncChain.then(run, run);
    this.syncChain = p.catch(() => {});
    this.syncing = p;
    p.finally(() => { if (this.syncing === p) this.syncing = null; }).catch(() => {});
    return p;
  }

  // ---------- 检索与阅读 ----------
  async search({ query, folderId = '', ext = '', limit } = {}, { fromSession = false } = {}) {
    const q = String(query || '').trim();
    if (!q) return { ok: false, code: 'empty-query', message: '请给出检索关键词' };
    let folders = this.activeFolders();
    if (!folders.length) return { ok: false, code: 'no-folders', message: '还没有启用的本地资料夹：请在 Hub「规则 › 本地资料夹」里添加' };
    if (fromSession && this.now() - this.lastScanAt > RESCAN_MS) {
      try { await this.sync(); } catch (error) { this.log(`检索前增量更新失败：${error.message}`); }
      folders = this.activeFolders();
    }
    if (folderId) folders = folders.filter(f => f.id === folderId || f.name === folderId);
    if (!folders.length) return { ok: false, code: 'bad-folder', message: '没有这个已启用的资料夹，可先用 local_docs_list 查看' };
    const names = new Map(folders.map(f => [f.id, f.name]));
    const r = await this.getIndex().search({ query: q, folderIds: folders.map(f => f.id), ext, limit });
    return {
      ok: true,
      query: q,
      tookMs: Math.round(r.tookMs * 10) / 10,
      count: r.hits.length,
      terms: r.terms,
      hits: r.hits.map(h => ({ ...h, folderName: names.get(h.folderId) || '', mtime: h.mtime ? new Date(h.mtime).toISOString() : '' })),
    };
  }

  async read({ docId, folderId, relativePath, chunkIndex = 0, maxChars } = {}) {
    const rel = String(relativePath || '').replace(/\\/g, '/');
    if (docId == null && (!folderId || !rel)) return { ok: false, code: 'bad-args', message: '请给出 docId，或 folderId + relativePath' };
    const active = this.activeFolders();
    if (docId == null) {
      // 直接给相对路径时，先做路径穿越检查：拼出来的真实路径必须仍在该资料夹里
      const folder = active.find(f => f.id === folderId || f.name === folderId);
      if (!folder) return { ok: false, code: 'bad-folder', message: '没有这个已启用的资料夹' };
      try {
        const hit = policy.resolveInsideFolders(path.join(folder.path, rel), [folder], { hubDataDir: this.dataDir });
        if (!hit) throw new Error('越界');
      } catch (error) { return { ok: false, code: 'denied', message: error.message }; }
      folderId = folder.id;
    }
    const doc = await this.getIndex().getDoc({ docId, folderId, relativePath: rel });
    if (!doc) return { ok: false, code: 'not-found', message: '索引里没有这份文档，可先用 local_docs_search 检索' };
    const folder = active.find(f => f.id === doc.folder_id);
    if (!folder) return { ok: false, code: 'denied', message: '这份文档所在的资料夹已停用或移除' };
    try { policy.resolveInsideFolders(path.join(folder.path, doc.rel), [folder], { hubDataDir: this.dataDir }); }
    catch (error) { return { ok: false, code: 'denied', message: error.message }; }
    if (doc.status !== 'ok') return { ok: false, code: doc.status, message: doc.note || '这份文档没有可读的文字' };
    const r = await this.getIndex().readChunks(doc.id, { chunkIndex, maxChars });
    return {
      ok: true, docId: Number(doc.id), title: doc.title, folderName: folder.name, relativePath: doc.rel, ext: doc.ext,
      chunkIndex: r.chunkIndex, nextChunkIndex: r.nextChunkIndex, totalChunks: r.totalChunks, text: r.text,
    };
  }

  list() {
    const snap = this.snapshot();
    return {
      ok: true,
      supported: snap.supported,
      folders: snap.folders.filter(f => f.enabled).map(f => ({
        folderId: f.id, name: f.name, path: f.path, docs: f.stats?.docs || 0, byExt: f.stats?.byExt || {},
        lastIndexedAt: f.lastIndexedAt ? new Date(f.lastIndexedAt).toISOString() : '',
      })),
    };
  }

  // ---------- 本机回环接口（给 local_docs MCP 子进程） ----------
  ensureBridge() {
    if (this.bridgeUrl) return Promise.resolve(this.bridgeUrl);
    if (this.bridgeStarting) return this.bridgeStarting;
    this.bridgeStarting = (async () => {
      const server = http.createServer((req, res) => this.handleHttp(req, res));
      server.requestTimeout = 30000;   // 慢速请求 30 秒断开
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      server.unref();
      // 启动过程中用户可能已把资料夹全关
      if (!this.hasActiveFolders()) { server.close(); return ''; }
      this.server = server;
      this.bridgeUrl = `http://127.0.0.1:${server.address().port}/tool`;
      atomicWrite(this.endpointFile, JSON.stringify({ url: this.bridgeUrl }));
      return this.bridgeUrl;
    })().finally(() => { this.bridgeStarting = null; });
    return this.bridgeStarting;
  }

  closeBridge() {
    try { this.server?.close(); this.server?.closeAllConnections?.(); } catch { /* 已关 */ }
    this.server = null;
    this.bridgeUrl = '';
    try { fs.rmSync(this.endpointFile, { force: true }); } catch { /* 无害 */ }
  }

  isListening() { return !!this.server?.listening; }

  handleHttp(req, res) {
    const sid = this.identityOf(String(req.headers.authorization || ''));
    if (req.method !== 'POST' || req.url !== '/tool' || !sid) { res.writeHead(403); res.end(); return; }
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', c => {
      if (tooLarge) return;
      total += c.length;
      if (total > MAX_BODY) { tooLarge = true; res.writeHead(413); res.end(); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', async () => {
      if (tooLarge) return;
      try {
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const result = await this.invoke({ ...request, callerSessionId: sid });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, result }));
      } catch (error) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 200) }));
      }
    });
  }

  checkRate(sid) {
    const t = this.now();
    const list = (this.calls.get(sid) || []).filter(x => t - x < RATE_WINDOW_MS);
    if (list.length >= RATE_MAX) return false;
    list.push(t);
    this.calls.delete(sid);
    this.calls.set(sid, list);
    while (this.calls.size > MAP_MAX) this.calls.delete(this.calls.keys().next().value);
    return true;
  }

  async invoke(request = {}) {
    const name = String(request.name || '');
    const args = request.arguments || {};
    const sid = String(request.callerSessionId || '-');
    if (!['local_docs_list', 'local_docs_search', 'local_docs_read'].includes(name)) throw new Error('未知工具');
    if (!this.checkRate(sid)) return { ok: false, code: 'rate-limited', message: '本会话 10 分钟内调用次数过多，请稍后再试' };
    const started = this.now();
    let r;
    try {
      if (name === 'local_docs_list') r = this.list();
      else if (name === 'local_docs_search') r = await this.search(args, { fromSession: true });
      else r = await this.read(args);
    } catch (error) {
      r = { ok: false, code: 'error', message: String(error?.message || error).slice(0, 200) };
    }
    // 日志只记操作、成败与耗时，不记关键词与正文
    this.log(`op=${name} ok=${!!r.ok} ms=${this.now() - started}`);
    return r;
  }

  identityOf(auth) {
    const m = /^Bearer ([a-f0-9]{48})$/.exec(String(auth || ''));
    if (!m) return null;
    const given = Buffer.from(m[1]);
    let owner = null;
    for (const [pass, sid] of this.passes) if (timingSafeEqual(Buffer.from(pass), given)) owner = sid;
    return owner;
  }

  passFor(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of this.passes) if (owner === id) return pass;
    const pass = randomBytes(24).toString('hex');
    this.passes.set(pass, id);
    while (this.passes.size > MAP_MAX) this.passes.delete(this.passes.keys().next().value);
    return pass;
  }

  revokeSession(sessionId) {
    const id = String(sessionId || '');
    for (const [pass, owner] of [...this.passes]) if (owner === id) this.passes.delete(pass);
    this.calls.delete(id);
  }

  // 打包后 mcp.js 在 app.asar 里，外部 CLI 拉起的 Node 读不到：物化到数据目录 mcp-entry.js
  mcpScript() {
    const src = path.join(__dirname, 'mcp.js');
    if (!/\.asar([\\/]|$)/i.test(__dirname)) return src;
    const out = path.join(this.dir, 'mcp-entry.js');
    try {
      const data = fs.readFileSync(src);
      let same = false;
      try { same = fs.readFileSync(out).equals(data); } catch { same = false; }
      if (!same) atomicWrite(out, data);
      this.mcpFile = out;
      return out;
    } catch { return src; }
  }

  mcpEntry(sessionId) {
    return {
      name: MCP_NAME,
      acp: true,
      command: this.nodeExecutable,
      args: [this.mcpScript()],
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        HUB_LOCAL_DOCS_ENDPOINT: this.endpointFile,
        HUB_LOCAL_DOCS_PASS: this.passFor(sessionId),
      },
    };
  }

  // 怠速零开销锁 3：没有启用的资料夹或不是普通会话，原样返回前序计划（不挂 MCP、不起子进程）
  sessionPlan(request, earlierPlan = null) {
    if (!this.hasActiveFolders() || !eligibleSession(request)) return earlierPlan;
    // 前序提供者回 {}（无 mcp 且无 env）表示明确不挂任何 MCP，照办
    if (earlierPlan && typeof earlierPlan === 'object' && !earlierPlan.mcp && !earlierPlan.env) return earlierPlan;
    const id = request?.opts?.id || request?.id;
    if (!id) return earlierPlan;
    const earlier = earlierPlan?.mcp ? (Array.isArray(earlierPlan.mcp) ? earlierPlan.mcp : [earlierPlan.mcp]) : [];
    if (earlier.some(e => e?.name === MCP_NAME)) return earlierPlan;
    this.ensureBridge().catch(error => this.log(`本机接口未启动：${error.message}`));
    return { ...(earlierPlan || {}), mcp: [...earlier, this.mcpEntry(id)] };
  }

  close() {
    this.closeBridge();
    try { this.index?.closeDb(); } catch { /* 无害 */ }
  }
}

module.exports = { LocalDocsService, eligibleSession, MCP_NAME, RESCAN_MS };
