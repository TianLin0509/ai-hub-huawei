"use strict";
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID, createHash } = require("node:crypto");
const { renameWithRetrySync } = require("./claude-project-trust");
const {
  projectPathKey,
  readProjectSearchRoots,
} = require("./session-search-projects");
const { isAiKind, isPasteSensitive } = require("./ai-kinds");
const hash = (x) => createHash("sha256").update(x).digest("hex");
// Scanning must never walk AppData-like trees or block on unreadable folders.
const SCAN_SKIP = new Set([
  "node_modules",
  "dist",
  "build",
  "output",
  "artifacts",
  "venv",
  "__pycache__",
  "target",
  "vendor",
  "coverage",
  "appdata",
  "application data",
]);
const SCAN_MAX_DIRS = 4000;
const SCAN_MAX_FILES = 500;
const RECEIPT_LIMIT = 30;
const { skipsHubRules, PREAMBLE: HUB_RULES_PREAMBLE } = require('./hub-rules');
// Hub 附带块（规则、工作区规则、梦境索引）2026-10-13 起放在用户正文前面（用户要求），
// 卡片按块拆开显示。更早的回执存的是 appendix（附在后面），同一提交编号重发时保持原位置。
const withEnvelope = (record, prompt) => record.prefix != null ? record.prefix + prompt : prompt + record.appendix;
// A context drop below half of its observed peak means the runtime compacted.
// The same judgement is shared with group-chat rules (core/context-compaction.js).
const { checkCompaction, COMPACTION_MIN_PEAK } = require("./context-compaction");
const contextIdentity = (s) =>
  [
    s.codexSid || s.ccSessionId || s.acpSid || s.id,
    s.nativeRuntime?.epoch || 0,
  ].join(":");
function readJSON(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw e;
  }
}
function atomicJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
    // Windows readers can briefly deny replacement. Bound exceptional waiting
    // to 120 ms; never unlink the last good snapshot to force a replacement.
    renameWithRetrySync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (cleanupError) {
      if (cleanupError.code !== "ENOENT") error.cleanupError = cleanupError;
    }
    throw error;
  }
}
function plainFiles(dir, depth = 0) {
  if (depth > 8) throw new Error("记忆目录层级过深");
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  return entries.flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) return [];
    if (e.isDirectory()) return plainFiles(p, depth + 1);
    return e.isFile() && /\.md$/i.test(e.name) ? [p] : [];
  });
}
function projectRoot(cwd) {
  let root = path.resolve(cwd);
  let here = root;
  while (true) {
    const git = path.join(here, ".git");
    if (fs.existsSync(git)) {
      if (fs.statSync(git).isFile()) {
        const pointer = fs
          .readFileSync(git, "utf8")
          .trim()
          .match(/^gitdir:\s*(.+)$/);
        if (pointer) {
          const admin = path.resolve(here, pointer[1]);
          const commonFile = path.join(admin, "commondir");
          if (fs.existsSync(commonFile)) {
            const common = path.resolve(
              admin,
              fs.readFileSync(commonFile, "utf8").trim(),
            );
            if (path.basename(common) === ".git") return path.dirname(common);
          }
        }
      }
      return here;
    }
    const up = path.dirname(here);
    if (up === here) return root;
    here = up;
  }
}

class HubMemoryService {
  constructor(deps) {
    Object.assign(this, deps);
    this.root = path.join(deps.dataDir, "memory");
    this.homeDir =
      deps.homeDir || process.env.CLAUDE_HUB_HOME_DIR || os.homedir();
    this.personalRuleHome = deps.homeDir || require('./agent-user-context').contextHome(process.env,deps.dataDir);
    this.ruleWarnings = new WeakMap();
    this.sends = new Map();
    this.logger = deps.logger || console;
    const {NativeMemoryEvidence}=require('./memory-native-evidence');
    this.nativeEvidence=new NativeMemoryEvidence({root:this.root,notify:()=>this.notify(),logger:this.logger});
    this.sessionManager.memoryService = this;
    // 造梦已下线（2026-12-05）：这里只确认规则与已有项目记忆索引的送达回执。
    deps.transcriptTap?.on("prompt-submitted", (e) => this.confirmSend(e));
  }
  notify() {
    this.sendToRenderer?.("memory:changed", {});
  }
  project(cwd) {
    const p = this.projectLocation(cwd);
    return { ...p, roots: readProjectSearchRoots(p.cwd).roots };
  }
  // 发送只需要当前项目的记忆位置。其他工作树的登记只在跨目录查找时读取。
  projectLocation(cwd) {
    if (!cwd || !path.isAbsolute(cwd))
      throw new Error("请先选择一个有工作目录的 session");
    const base = projectRoot(cwd);
    const id = hash(projectPathKey(base)).slice(0, 24);
    return {
      id,
      cwd: base,
      dir: path.join(this.root, id),
      label: path.basename(base),
    };
  }
  session(id) {
    const s =
      this.sessionManager.getSession(id) ||
      this.getPersistedSessions?.().find((x) => x.id === id);
    if (!s) throw new Error("当前 session 不存在");
    return s;
  }
  sessionProject(s) {
    // A dream session works in its task folder, but belongs to its source project.
    if (s.purpose === "memory-dream") {
      const job = readJSON(path.join(s.cwd, "job.json"), null);
      if (job?.sessionId === s.id) return job.project;
    }
    return this.project(s.cwd);
  }
  pointer(p) {
    return readJSON(path.join(p.dir, "current.json"), null);
  }
  versionDir(p, pointer = this.pointer(p)) {
    if (!pointer) return null;
    if (!/^[\w-]+$/.test(pointer.version)) throw new Error("记忆版本无效");
    return path.join(p.dir, "versions", pointer.version);
  }
  async catalog(force = false) {
    const sessions = [...(this.getPersistedSessions?.() || [])];
    // Include newly opened sessions before the next state persistence.
    for (const entry of this.sessionManager.sessions?.values() || []) {
      const s = entry.info || entry;
      if (s.id && !sessions.some(x => x.id === s.id)) sessions.push(s);
    }
    const seeds = sessions.map(({id, kind, cwd, purpose, transcriptKind, codexSessionsRoot, codexProfile}) =>
      ({id, kind, cwd, purpose, transcriptKind, codexSessionsRoot, codexProfile}));
    // Registry read is read-only and does not prune or rewrite production state.
    const registryPath = this.workspaceService.getRegistryPath?.();
    const workspaces = registryPath ? (await fs.promises.readFile(registryPath,'utf8')
      .then(text=>JSON.parse(text).workspaces || []).catch(e=>{if(e.code==='ENOENT')return [];throw e;})) : [];
    const key = hash(JSON.stringify([seeds,workspaces]));
    if (this.catalogFlight) {
      const data = await this.catalogFlight;
      if (this.catalogCache?.key === key && this.catalogCache.data === data) return data;
      return this.catalog(force);
    }
    if (!force && this.catalogCache?.key === key && Date.now() - this.catalogCache.at < 30000)
      return this.catalogCache.data;
    const { Worker } = require('node:worker_threads');
    const generation = this.catalogGeneration || 0;
    const flight = new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'hub-memory-catalog.js'), { workerData: {
        homeDir: this.homeDir, workspaceRoot: this.workspaceService.getWorkspaceRoot(), memoryRoot: this.root, sessions: seeds, workspaces,
        legacyWorkspaceRoots: typeof this.workspaceService.getLegacyWorkspaceRoots === 'function' ? this.workspaceService.getLegacyWorkspaceRoots() : [],
      }});
      let settled = false;
      const finish = (error, data) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        if (error) reject(error); else resolve(data);
      };
      const timer = setTimeout(() => { finish(new Error('记忆文件库扫描超时，请重试')); void worker.terminate(); }, 60000);
      worker.on('message', r => finish(r.ok ? null : new Error(r.error), r.data));
      worker.on('error', error => finish(error));
      worker.on('exit', code => { if (!settled) finish(new Error(`记忆扫描进程提前退出 (${code})`)); });
    });
    this.catalogFlight = flight.then(data => {
      if (generation === (this.catalogGeneration || 0)) this.catalogCache = {key, data, at: Date.now()};
      return data;
    }).finally(() => { this.catalogFlight = null; });
    const data = await this.catalogFlight;
    if (generation !== (this.catalogGeneration || 0)) return this.catalog(true);
    return data;
  }
  async sourceFor(request) {
    if (typeof request === 'string') return this.session(request);
    if (request?.sessionId) return this.session(request.sessionId);
    const catalog = await this.catalog();
    const project = catalog.projects.find(p => p.id === request?.projectId);
    if (!project) throw new Error('请选择一个已有项目');
    return { cwd: project.cwd, kind: request.kind || (require('./company-ai-policy').companyOnly() ? 'codeagent' : 'codex') };
  }
  async context(sessionId, force = false) {
    const s = { ...this.session(sessionId) };
    const identity = contextIdentity(s);
    this.nativeContextReader ||= new (require('./memory-native-context').NativeContextReader)();
    const nativeTask = (s.ccSessionId && !s.codexSid
      ? this.nativeEvidence.read(s).then(evidence => ({ entries: evidence.rows.map(row => ({
          ...row, key: 'claude:' + row.id, source: 'native', sentAt: row.observedAt, status: '加载事件',
        })), warnings: [...evidence.warnings, ...(evidence.persistenceError ? [evidence.persistenceError] : [])] }))
      : this.nativeContextReader.read(s.codexSid ? { ...s, transcriptKind: 'codex' } : s, { force }))
      .catch(error => ({ entries: [], warnings: ['原生注入记录读取失败：' + error.message] }));
    const warnings = [];
    const readReceipts = async (suffix, label) => {
      try {
        const records = JSON.parse(await fs.promises.readFile(path.join(this.root, 'context', hash(sessionId + suffix) + '.json'), 'utf8'));
        if (!Array.isArray(records) || records.some(r => !r || typeof r !== 'object')) throw new Error('回执格式无效');
        return records;
      } catch (e) { if (e.code !== 'ENOENT') warnings.push(label + '读取失败：' + e.message); return []; }
    };
    const history = (await Promise.all([readReceipts(':hub-rules', 'Hub 规则页回执'), readReceipts(':workspace', 'Hub 共享规则回执'), readReceipts('', 'Hub 索引回执')])).flat();
    // Evidence is bound to the native session identity/epoch, never to a cwd alone.
    const current = history.filter(r => r.identity === identity);
    const native = await nativeTask;
    const latest = this.session(sessionId);
    if (identity !== contextIdentity(latest) || s.transcriptPath !== latest.transcriptPath) throw new Error('当前原生会话已切换，请刷新重试');
    return {
      session: { id: s.id, title: s.title, cwd: s.cwd, kind: s.kind },
      receipts: current.filter(r => r.status === 'sent'),
      nativeEntries: native.entries,
      warnings: [...warnings, ...(native.warnings || [])],
      unconfirmed: current.filter(r => r.status !== 'sent').length,
      note: '原生规则与记忆来自本会话实际记录。Codex 显示最近注入正文快照；Claude 加载事件只证明曾读取该路径，预览另行标明当前磁盘内容。Hub 共享规则与梦境索引来自确认提交回执。这些记录不能证明上下文压缩后仍完整保留，也不代表索引链接的正文已读取。' + (native.compactedAt ? ' 本会话有压缩记录。' : ''),
    };
  }
  snapshot(sessionId) {
    // Compatibility snapshot for existing clients; discovery belongs to catalog().
    const s = this.session(sessionId), p = this.sessionProject(s), version = this.versionDir(p);
    const receipts = readJSON(
      path.join(this.root, "context", hash(sessionId) + ".json"),
      [],
    );
    const latest = receipts.find(
      (r) => r.status === "sent" && r.identity === contextIdentity(s),
    );
    const current = this.pointer(p);
    return {
      session: { id: s.id, title: s.title, cwd: s.cwd, kind: s.kind },
      project: p,
      files: [],
      nativeFiles: [],
      nativeNote: "文件发现已移至全局文件库。",
      receipts,
      currentVersion: current?.version || null,
      indexPath: version && path.join(version, "DREAM_INDEX.md"),
      pending:
        s.purpose !== "memory-dream" &&
        !!current &&
        latest?.version !== current.version,
    };
  }
  // Path of the derived chat log for this session; null when not indexed yet.
  async transcript(sessionId) {
    const s = this.session(sessionId);
    return (
      (await this.searchService.transcriptFor?.({ hubSessionId: s.id })) || null
    );
  }
  isAggregateRoot(dir) {
    const key = projectPathKey(dir);
    const home = [this.homeDir, os.homedir()];
    return [
      ...home,
      path.parse(path.resolve(dir)).root,
      path.join(path.parse(os.homedir()).root, "Vibe"),
    ].some((root) => projectPathKey(root) === key);
  }
  async scan(request) {
    const p = this.sessionProject(await this.sourceFor(request)),
      files = [];
    const shallow = this.isAggregateRoot(p.cwd);
    const maxDepth = shallow ? 0 : 5;
    let dirs = 0,
      unreadable = 0,
      truncated = false;
    const visit = async (dir, depth) => {
      if (truncated) return;
      if (++dirs > SCAN_MAX_DIRS) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        unreadable++;
        return;
      }
      for (const e of entries) {
        if (truncated) return;
        if (
          e.isSymbolicLink() ||
          e.name.startsWith(".") ||
          SCAN_SKIP.has(e.name.toLowerCase())
        )
          continue;
        const file = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < maxDepth) await visit(file, depth + 1);
        } else if (e.isFile() && /\.md$/i.test(e.name)) {
          files.push({
            path: file,
            label: path.relative(p.cwd, file),
            group: "项目文档",
            owner: "项目维护",
            status: "可按需读取",
          });
          if (files.length >= SCAN_MAX_FILES) truncated = true;
        }
      }
    };
    await visit(p.cwd, 0);
    const notes = [
      shallow
        ? "当前目录是聚合根，只列出顶层 Markdown，不递归子目录。"
        : "扫描项目内 Markdown，排除依赖、构建、产物和隐藏目录，最多 5 层。",
    ];
    if (truncated)
      notes.push(
        `已达上限（${SCAN_MAX_FILES} 个文件或 ${SCAN_MAX_DIRS} 个目录），结果不完整。`,
      );
    if (unreadable) notes.push(`${unreadable} 个目录无权限读取，已跳过。`);
    notes.push("原文件不改动。");
    return { files, truncated, note: notes.join("") };
  }
  async withIndex(sid, prompt, kind, options, send) {
    const s = this.sessionManager.getSession(sid);
    if (
      !s ||
      !s.cwd ||
      !(
        isAiKind(String(kind).replace(/-resume$/, "")) || isPasteSensitive(kind)
      ) ||
      s.purpose === "memory-dream" ||
      String(prompt).trimStart().startsWith("/")
    )
      return send(prompt);
    const receiptFile = path.join(this.root, "context", hash(sid) + ".json");
    const history = readJSON(receiptFile, []);
    const submissionId =
      options.clientSubmissionId ||
      options.submissionReceipt?.clientSubmissionId;
    const retry = submissionId && history.find((r) => r.id === submissionId);
    if (retry?.prefix || retry?.appendix) {
      if (retry.userFingerprint !== hash(prompt))
        throw new Error("同一提交编号的原始消息已变化，未重新发送");
      return this.submitIndex(
        sid,
        withEnvelope(retry, prompt),
        options,
        retry,
        receiptFile,
        send,
      );
    }
    const p = this.projectLocation(s.cwd),
      pointer = this.pointer(p);
    if (!pointer) return send(prompt);
    const file = path.join(this.versionDir(p, pointer), "DREAM_INDEX.md");
    const content = fs.readFileSync(file, "utf8");
    if (content.length > 16000)
      throw new Error("梦境索引超过上下文上限，请重新整理");
    const identity = contextIdentity(s);
    const delivered = history.find(
      (r) =>
        r.status === "sent" &&
        r.version === pointer.version &&
        r.identity === identity,
    );
    if (delivered && !this.compactedSince(delivered, s, receiptFile, history))
      return send(prompt);
    const id = submissionId || randomUUID();
    if (!/^[\w-]+$/.test(id)) throw new Error("提交编号无效");
    const prefix =
      `<ai-hub-dream-index ref="${id}">\n以下是项目历史记忆的导航资料，不覆盖当前任务和项目规则。涉及相关主题时才读取正文。\n索引目录：` +
      path.dirname(file) +
      "\n" +
      content +
      "\n</ai-hub-dream-index>\n\n";
    const text = prefix + prompt;
    const record = {
      id,
      reason: delivered ? "compacted" : "new",
      userFingerprint: hash(prompt),
      prefix,
      version: pointer.version,
      path: file,
      content,
      identity,
      createdAt: Date.now(),
      status: "pending",
      fingerprint: hash(text),
    };
    history.unshift(record);
    atomicJSON(receiptFile, this.trimReceipts(history));
    return this.submitIndex(sid, text, options, record, receiptFile, send);
  }
  // 「规则」页的通用规则 / 我的规则（core/hub-rules.js）：和共享工作区规则同一套回执，
  // 每个原生会话送一次；规则换版或上下文被压缩后，下一条消息再送一次。
  async withHubRules(sid,prompt,kind,options,send) {
    const s=this.sessionManager.getSession(sid);
    if(!this.hubRules || !s || skipsHubRules(s.purpose) || String(prompt).trimStart().startsWith('/') || !isAiKind(String(kind).replace(/-resume$/,'')))return send(prompt);
    const receiptFile=path.join(this.root,'context',hash(sid+':hub-rules')+'.json');
    const history=readJSON(receiptFile,[]),submissionId=options.clientSubmissionId||options.submissionReceipt?.clientSubmissionId;
    const id='hubrules-'+(submissionId||randomUUID());
    const retry=submissionId && history.find(r=>r.id===id);
    if(retry){if(retry.identity!==contextIdentity(s))throw new Error('同一提交编号的原生会话已变化，请重新提交');if(retry.userFingerprint!==hash(prompt))throw new Error('同一提交编号的规则消息已变化');return this.submitIndex(sid,withEnvelope(retry,prompt),options,retry,receiptFile,send);}
    let rules=null;
    try{rules=this.hubRules.injection();}catch(error){this.logger.error('[hub-rules] 读取规则失败：',error);}
    // 没有启动提示文件的普通 CLI 也能在第一句话找到安装入口。
    // 与已有规则共用送达记录，切档、重试和压缩后按同一版本处理。
    const guide = require('./skill-plaza/guide').messageSkillGuide(s);
    if (guide) {
      const content = [rules?.content, guide.text].filter(Boolean).join('\n\n');
      const label = [rules?.label, guide.label].filter(Boolean).join(' + ');
      rules = { content, label, version: hash(JSON.stringify([rules?.version, guide.version, content])) };
    }
    const identity=contextIdentity(s);
    const delivered=history.find(r=>r.status==='sent'&&r.identity===identity);
    const context=checkCompaction(delivered?.peakContext,s.contextUsed);
    // 未报告用量的客户端无法证明旧规则仍在，切档时保留完整规则。
    const reuseBase = Number.isFinite(s.contextUsed) && s.contextUsed > 0 && !context.compacted;
    // 组队指引随基础规则一起确认送达。切换精简/标准只需发送新偏好，换会话或压缩后仍补发整份。
    rules=require('./team-guide').withDriverRules(s,rules);
    rules=require('./task-mode').taskRules(s,rules,reuseBase ? delivered?.baseVersion : undefined);
    if(!rules)return send(prompt);
    // Claude 启动时已把同一版写进系统提示（session-manager 的 hubRulesSystemPrompt），压缩后也还在，不再随消息送。
    if(s.hubRulesSystem?.version===rules.version)return send(prompt);
    const {content,version}=rules;
    if(delivered?.version===version&&!this.compactedSince(delivered,s,receiptFile,history))return send(prompt);
    if(!/^[\w-]+$/.test(id))throw new Error('提交编号无效');
    const prefix=`<ai-hub-rules ref="${id}">\n${require('./task-mode').ruleIntro(rules,HUB_RULES_PREAMBLE)}\n${content}\n</ai-hub-rules>\n\n`;
    const record={id,kind:'hub-rules',label:rules.label,content,version,identity,createdAt:Date.now(),status:'pending',
      prefix,userFingerprint:hash(prompt),fingerprint:hash(prefix+prompt),reason:delivered?(delivered.version===version?'compacted':'changed'):'new'};
    if (rules.baseVersion) {
      record.baseVersion=rules.baseVersion;
      if (rules.modeOnly) record.peakContext=context.peak;
    }
    history.unshift(record);atomicJSON(receiptFile,this.trimReceipts(history));
    return this.submitIndex(sid,prefix+prompt,options,record,receiptFile,send);
  }
  // 规则页「送达情况」：每个会话最近一次带规则的消息。
  hubRulesDeliveries() {
    const sessions=this.sessionManager.getAllSessions?.()||[];
    return sessions.filter(s=>isAiKind(String(s.kind).replace(/-resume$/,''))).map(s=>{
      const record=readJSON(path.join(this.root,'context',hash(s.id+':hub-rules')+'.json'),[])[0];
      if(!record&&s.hubRulesSystem)return {sessionId:s.id,title:s.title||s.name||s.kind,kind:s.kind,status:'system',label:s.hubRulesSystem.label,at:s.createdAt||null,reason:'launch'};
      return {sessionId:s.id,title:s.title||s.name||s.kind,kind:s.kind,status:record?.status||null,label:record?.label||null,at:record?.sentAt||record?.createdAt||null,reason:record?.reason||null};
    });
  }
  async withWorkspaceRules(sid,prompt,kind,options,send) {
    const s=this.sessionManager.getSession(sid);
    // 写作群成员（purpose=writing）不追加共享工作区规则：产物命名之类的工程规则会把 AI 腔带进文章
    if(!s?.cwd || s.purpose==='memory-dream' || require('./session-scenes').isCleanPurpose(s.purpose) || String(prompt).trimStart().startsWith('/') || !isAiKind(String(kind).replace(/-resume$/,'')))return send(prompt);
    const receiptFile=path.join(this.root,'context',hash(sid+':workspace')+'.json');
    const history=readJSON(receiptFile,[]),submissionId=options.clientSubmissionId||options.submissionReceipt?.clientSubmissionId;
    const id='workspace-'+(submissionId||randomUUID());
    const retry=submissionId && history.find(r=>r.id===id);
    if(retry){if(retry.identity!==contextIdentity(s))throw new Error('同一提交编号的原生会话已变化，请重新提交');if(retry.userFingerprint!==hash(prompt))throw new Error('同一提交编号的工作区规则消息已变化');return this.submitIndex(sid,withEnvelope(retry,prompt),options,retry,receiptFile,send);}
    const live=this.sessionManager.sessions?.get(sid) || s;
    const warnings=new Set();
    const sources=require('./memory-rule-files').sharedWorkspaceRules({session:s,workspaceService:this.workspaceService,
      homeDir:this.personalRuleHome,nativeCoverage:live.nativeRuleCoverage,onPersonalWarning:message=>warnings.add(message)});
    for(const message of warnings) if(!this.ruleWarnings.get(live)?.has(message))
      this.sessionManager.emit?.('session-notice',{sessionId:sid,level:'warning',message});
    if(warnings.size)this.ruleWarnings.set(live,warnings);
    else this.ruleWarnings.delete(live);
    if(!sources.length)return send(prompt);
    const content=sources.map(f=>`来源：${f.path}\n${f.content}`).join('\n\n'),version=hash(content),identity=contextIdentity(s);
    const delivered=history.find(r=>r.status==='sent'&&r.identity===identity);
    if(delivered?.version===version&&!this.compactedSince(delivered,s,receiptFile,history))return send(prompt);
    if(!/^[\w-]+$/.test(id))throw new Error('提交编号无效');
    const prefix=`<ai-hub-workspace-rules ref="${id}">\n以下为当前工作目录适用的共享规则，保持原有路径范围，不覆盖用户本次明确要求。\n${content}\n</ai-hub-workspace-rules>\n\n`;
    const record={id,kind:'workspace',label:'共享工作区规则',path:sources[0].path,content,version,identity,createdAt:Date.now(),status:'pending',
      prefix,userFingerprint:hash(prompt),fingerprint:hash(prefix+prompt),reason:delivered?(delivered.version===version?'compacted':'changed'):'new'};
    history.unshift(record);atomicJSON(receiptFile,this.trimReceipts(history));
    return this.submitIndex(sid,prefix+prompt,options,record,receiptFile,send);
  }
  // Runtimes compact without a shared signal; a large context drop is the
  // provider-neutral evidence that an earlier index may no longer be present.
  compactedSince(record, s, receiptFile, history) {
    const previous = record.peakContext || 0;
    const { compacted, peak } = checkCompaction(previous, s.contextUsed);
    if (compacted) return true;
    // 低于压缩判据的峰值不会影响后续判断。高于阈值仍同步落盘，沿用本次同步读取的同一个数组。
    if (peak >= COMPACTION_MIN_PEAK && peak > previous) {
      record.peakContext = peak;
      if (history) atomicJSON(receiptFile, this.trimReceipts(history));
      else this.saveReceipt(receiptFile, record);
    }
    return false;
  }
  trimReceipts(history) {
    if (history.length <= RECEIPT_LIMIT) return history;
    // Keep pending records so a late confirmation can still be matched.
    const kept = history.slice(0, RECEIPT_LIMIT);
    return kept.concat(
      history.slice(RECEIPT_LIMIT).filter((r) => r.status === "pending"),
    );
  }
  async submitIndex(sid, text, options, record, receiptFile, send) {
    this.sends.set(sid + ":" + record.id, { sid, record, receiptFile });
    if (options.submissionReceipt) {
      const { promptFingerprint } = require("./prompt-submission-receipts");
      options.submissionReceipt.fingerprint = promptFingerprint(text);
      options.submissionReceipt.contentFingerprint = promptFingerprint(
        text.replace(/\s/g, ""),
      );
    }
    try {
      const result = await send(text);
      if (record.status !== "sent") {
        record.status =
          result === false || result?.ok === false ? "failed" : "unconfirmed";
        this.saveReceipt(receiptFile, record);
      }
      this.notify();
      this.sends.delete(sid + ":" + record.id);
      return result;
    } catch (error) {
      if (record.status !== "sent") record.status = "failed";
      this.saveReceipt(receiptFile, record);
      this.notify();
      this.sends.delete(sid + ":" + record.id);
      throw error;
    }
  }
  saveReceipt(file, record) {
    const history = readJSON(file, []);
    const at = history.findIndex((r) => r.id === record.id);
    if (at < 0) history.unshift(record);
    else history[at] = record;
    atomicJSON(file, this.trimReceipts(history));
  }
  confirmSend(e) {
    if(typeof e.text!=='string')return;
    for(const match of e.text.matchAll(/<ai-hub-(dream-index|workspace-rules|rules) ref="([\w-]+)">/g))
      this.confirmOneSend(e,match[2],match[1]==='workspace-rules'?':workspace':match[1]==='rules'?':hub-rules':'');
  }
  confirmOneSend(e,ref,suffix) {
    const sid = e.sessionId || e.hubSessionId;
    if (!sid || typeof e.text !== "string") return;
    // CLIs may normalize whitespace in their transcripts, so the envelope's
    // ref plus the index body is the evidence, not a byte-exact hash.
    if (!ref) return;
    const matches = (r) =>
      r.id === ref &&
      r.status !== "sent" &&
      e.text.replace(/\s/g, "").includes(String(r.content).replace(/\s/g, ""));
    let pending = [...this.sends.values()].find(
      (p) => p.sid === sid && matches(p.record),
    );
    if (!pending) {
      const receiptFile = path.join(this.root, "context", hash(sid+suffix) + ".json");
      try {
        const record = readJSON(receiptFile, []).find(matches);
        if (record) pending = { sid, record, receiptFile };
      } catch (error) {
        this.logger.error("[memory] context receipt read failed:", error);
        return;
      }
    }
    if (!pending) return;
    const s = this.sessionManager.getSession(sid);
    const currentIdentity = contextIdentity(s || { id: sid });
    // A late acknowledgement from a retired native session must not be
    // relabelled as context in the replacement session. Initial binding may
    // replace only the temporary Hub id, within the same runtime epoch.
    if (pending.record.identity !== currentIdentity &&
        pending.record.identity !== [sid, s?.nativeRuntime?.epoch || 0].join(':')) return;
    pending.record.status = "sent";
    pending.record.sentAt = Date.now();
    pending.record.identity = currentIdentity;
    try {
      const history = readJSON(pending.receiptFile, []);
      const at = history.findIndex((r) => r.id === pending.record.id);
      if (at >= 0) history[at] = pending.record;
      atomicJSON(pending.receiptFile, history);
      this.sends.delete(sid + ":" + pending.record.id);
      this.notify();
    } catch (error) {
      this.logger.error("[memory] context receipt save failed:", error);
    }
  }
}
module.exports = {
  HubMemoryService,
  projectRoot,
  plainFiles,
  atomicJSON,
  readJSON,
};
