'use strict';

const { isUsableCodexRolloutPath, readCodexRolloutMeta } = require('../../core/codex-transcript-parser.js');
const { isKimiCliKind: defaultIsKimiCliKind } = require('../../core/ai-kinds.js');
const { parseKimiWireToTurns: defaultParseKimiWireToTurns } = require('../../core/kimi-transcript-parser.js');
const { isFreshSession, isUnsubmittedBranch } = require('../../core/session-history-state');
const {
  MAX_BRANCH_DEPTH,
  applyTailLimit,
  mergeInheritedTurns,
  resolveForkTimestamp,
} = require('../../core/branch-transcript-inheritance.js');
const { compactTurnsToolOutputs } = require('../../core/transcript-tool-compact.js');
const { readToolResultFromTranscriptFile } = require('../../core/claude-tool-details.js');
const lineage = require('../../core/claude-transcript-lineage.js');

// 增量刷新（turn-complete 回填）用 limit:1 只取最新一条回答，合并前置历史后再切尾
// 结果完全一样，白搭一次父 transcript 解析。除此之外的窗口都照常继承。
const BRANCH_INHERITANCE_MIN_LIMIT = 2;
const ANCESTOR_OVERLAP_TURNS = 8;

function defaultDefer() {
  return new Promise(resolve => setImmediate(resolve));
}

async function runTranscriptParser(deps, kind, transcriptPath, parseOpts, fallbackParser) {
  if (parseOpts && parseOpts.compactToolOutputs) rememberCompactedTranscript(transcriptPath);
  if (deps.transcriptParserService && typeof deps.transcriptParserService.parse === 'function') {
    return deps.transcriptParserService.parse(kind, transcriptPath, parseOpts);
  }
  const turns = await fallbackParser(transcriptPath, parseOpts);
  const list = Array.isArray(turns) ? turns : [];
  return { turns: parseOpts && parseOpts.compactToolOutputs ? compactTurnsToolOutputs(list, { transcriptPath }) : list, meta: {} };
}

// Only transcripts this process has itself served as compacted card history
// can be read back through `claude-transcript:tool-result`; the window cannot
// name an arbitrary file.
const COMPACTED_TRANSCRIPTS_MAX = 2000;
const compactedTranscripts = new Set();
function transcriptKey(file) {
  return require('path').resolve(String(file || '')).toLowerCase();
}
function rememberCompactedTranscript(file) {
  if (!file) return;
  const key = transcriptKey(file);
  compactedTranscripts.delete(key);
  compactedTranscripts.add(key);
  if (compactedTranscripts.size > COMPACTED_TRANSCRIPTS_MAX) compactedTranscripts.delete(compactedTranscripts.values().next().value);
}

async function readCompactedToolResult(reference = {}) {
  const file = reference && reference.transcriptPath;
  const itemId = reference && typeof reference.itemId === 'string' ? reference.itemId : '';
  if (!file || !itemId || !compactedTranscripts.has(transcriptKey(file))) {
    throw new Error('未找到完整工具来源，请重新载入会话');
  }
  const full = await readToolResultFromTranscriptFile(file, itemId);
  if (full == null) throw new Error('Claude 原生记录中已找不到这段工具输出的全文');
  return full;
}

// 分支会话的祖先记录既可能是活会话，也可能只剩落盘记录（休眠 / Hub 重启后）。
function lookupSessionRecord(sessionId, deps) {
  const id = String(sessionId || '');
  if (!id) return null;
  const live = deps.sessionManager && typeof deps.sessionManager.getSession === 'function'
    ? deps.sessionManager.getSession(id)
    : null;
  if (live) return { record: live, live: true };
  const persisted = typeof deps.getPersistedSessions === 'function' ? deps.getPersistedSessions() : [];
  const found = (Array.isArray(persisted) ? persisted : []).find(item => item && item.hubId === id);
  return found ? { record: found, live: false } : null;
}

// Codex 的 rollout 头里写着 fork 时刻（session_meta.timestamp），比任何推断都准。
function codexProviderForkAt(session, transcriptPath) {
  if (!transcriptPath || !session || !session.codexSid) return 0;
  try {
    const meta = readCodexRolloutMeta(transcriptPath);
    if (!meta || !meta.forked_from_id) return 0;
    const at = Date.parse(meta.timestamp || '');
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

/**
 * 给分支会话补上分支之前的对话。
 *
 * 为什么必须补：`codex fork <sid>` 的新 rollout **一条父历史都不写**（2026-08-28 对
 * 4 个真实 fork 文件实测：首个 task_started 之前的 response_item/message 全是 0 条），
 * 于是卡片视图从分支那一刻开始，之前的内容彻底看不到。Claude 的 `--fork-session`
 * 会整份复制，跑同一条路径也安全 —— 签名去重会把重复的部分全滤掉。
 */
async function withInheritedBranchTurns(args, deps, liveSession, childTurns, parseOpts, transcriptPath) {
  const depth = Number(args && args.__branchDepth) || 0;
  if (depth >= MAX_BRANCH_DEPTH) return childTurns;
  const limit = Number(parseOpts && parseOpts.limit);
  if (Number.isFinite(limit) && limit < BRANCH_INHERITANCE_MIN_LIMIT && !parseOpts?.includeBranchHistory) return childTurns;

  // 休眠 / Hub 重启后的分支会话拿不到活对象，branchSourceSessionId 只在落盘记录里。
  const session = liveSession
    || (args && args.hubSessionId ? (lookupSessionRecord(args.hubSessionId, deps) || {}).record : null);
  const parentId = session && session.branchSourceSessionId;
  if (require('../../core/codeagent-prefix-branch').prefixBranch(session)) return childTurns;
  if (!parentId) return childTurns;

  const parent = lookupSessionRecord(parentId, deps);
  if (!parent) return childTurns;

  const parentResult = await parseSessionTranscript({
    // hubSessionId 一定要带上：祖先自己也可能是分支，而它若已休眠，
    // branchSourceSessionId 只能靠这个 id 从落盘记录里查回来，否则多级分支链
    // 只继承得到一层。祖先不活时 parseSessionTranscript 会自动落到下面这几个
    // 显式字段上（Codex 侧此时只校验「是不是一份可用的顶层 rollout」）。
    hubSessionId: parentId,
    ccSessionId: parent.record.ccSessionId || null,
    transcriptPath: parent.record.transcriptPath || null,
    kind: parent.record.kind || null,
    opts: { ...parseOpts, fromTail: true },
    __branchDepth: depth + 1,
  }, deps);

  const parentTurns = parentResult && Array.isArray(parentResult.turns) ? parentResult.turns : [];
  if (!parentTurns.length) return childTurns;

  const forkAt = resolveForkTimestamp({
    session,
    childTurns,
    providerForkAt: codexProviderForkAt(session, transcriptPath),
  });
  const merged = mergeInheritedTurns(parentTurns, childTurns, { forkAt, sourceSessionId: parentId });
  // 合并后重新收口到调用方要的窗口，否则一条长父会话会把 limit 翻倍。
  return applyTailLimit(merged, limit, parseOpts && parseOpts.fromTail);
}

// DSH 分支会话的整段视图（不是只取某一轮）才补「分支前」标记。
function isDshBranchView(session, opts) {
  return !!session && String(session.kind || '').replace(/-resume$/, '') === 'deepseek-acp' && !!session.branchSourceSessionId
    && !(opts && (opts.turnId || opts.latestTurn));
}

async function parseProviderTranscript(args = {}, deps) {
  const {
    defaultCodexSessionsRoot,
    defer = defaultDefer,
    findCodexRolloutByCwd,
    findCodexRolloutBySid,
    findTranscriptByCCSessionId,
    isCodexCliKind,
    parseClaudeTranscriptToTurns,
    parseCodexRolloutToTurns,
    sessionManager,
    transcriptTap,
    updateSessionTranscriptBinding,
  } = deps;
  const validateCodexRolloutPath = typeof deps.isUsableCodexRolloutPath === 'function'
    ? deps.isUsableCodexRolloutPath
    : isUsableCodexRolloutPath;
  const isKimiCliKind = typeof deps.isKimiCliKind === 'function' ? deps.isKimiCliKind : defaultIsKimiCliKind;
  const parseKimiWireToTurns = typeof deps.parseKimiWireToTurns === 'function'
    ? deps.parseKimiWireToTurns
    : defaultParseKimiWireToTurns;

  await defer();

  const { hubSessionId, ccSessionId, transcriptPath: inPath, kind: inKind, opts } = args || {};
  let session = null;
  let transcriptPath = null;
  try {
    session = hubSessionId ? sessionManager.getSession(hubSessionId) : null;
    const nativeCodex = hubSessionId && (sessionManager.getNativeSession?.(hubSessionId) || sessionManager.getNativeCodex?.(hubSessionId));
    if (nativeCodex) {
      try {
        if (!require('../../core/codex-native-runtime').isUnstartedRuntime(nativeCodex.runtime)) await nativeCodex.start();
      } catch (error) {
        // A failed connection must not hide saved Codex history. Only read the
        // bound, identity-checked file; this is not a reconnect or turn replay.
        // ACP 卡片没连上（启动取消、超时、断开）：照样显示 Hub 已存的卡片历史（新会话就是空的），原因由输入框状态行说，
        // 不在卡片区报「加载历史失败：ACP 连接已关闭」。
        if (session?.runtimeBackend === 'acp' && typeof nativeCodex.readTranscript === 'function') {
          const parseOpts = { limit: 50, fromTail: true, ...(opts || {}) };
          let turns = [];
          try { turns = nativeCodex.readTranscript({ ...parseOpts, toolPreviews: true }) || []; } catch (_) { turns = []; }
          if (isDshBranchView(session, opts)) {
            try { turns = await withInheritedBranchTurns(args, deps, session, turns, parseOpts, session?.transcriptPath || null); }
            catch (_) { /* 保留子分支已读取的本地记录 */ }
          }
          return { turns, transcriptPath: null, source: 'acp', error: null, connectionError: error.message };
        }
        const sid=session?.codexSid || nativeCodex.runtime?.threadId;
        const saved=session?.transcriptPath || nativeCodex.options?.resumePath;
        if (session?.runtimeBackend !== 'codex-app-server' || !sid || !saved
            || !validateCodexRolloutPath(saved,sid)) throw error;
        transcriptPath=saved;
        const parseOpts={limit:50,fromTail:true,...opts};
        const parsed=await runTranscriptParser(deps,'codex',saved,parseOpts,parseCodexRolloutToTurns);
        return {turns:await withInheritedBranchTurns(args,deps,session,parsed.turns,parseOpts,saved),
          transcriptPath:saved,source:'codex-rollout',error:null,connectionError:error.message,
          parseMs:parsed.meta.parseMs,parseCacheHit:!!parsed.meta.cacheHit};
      }
      const refreshIds=session?.runtimeBackend==='codex-app-server' && Array.isArray(opts?.refreshTurnIds)
        ? [...new Set(opts.refreshTurnIds.filter(id=>typeof id==='string' && id.length<=256))].slice(0,128) : [];
      const displayIds=new Set(Array.isArray(opts?.refreshDisplayIds)?opts.refreshDisplayIds.filter(id=>typeof id==='string' && id.length<=512).slice(0,4096):[]);
      const refreshedTurns=refreshIds.flatMap(turnId=>nativeCodex.readTranscript({turnId,limit:Infinity,toolPreviews:true}))
        .flatMap(turn=>{
          if(!Array.isArray(turn.displayMessages))return displayIds.has(turn.id)?[turn]:[];
          const final=[...turn.displayMessages].reverse().find(m=>['final_answer','final'].includes(m.phase));
          const messages=turn.displayMessages.filter(m=>displayIds.has(m.id)||m===final);
          return messages.length || displayIds.has(turn.id+':activity') ? [{...turn,displayMessages:messages}] : [];
        });
      let nativeTurns=nativeCodex.readTranscript({...opts,toolPreviews:true});
      // DSH 的 /fork 把源会话的历史整份复制进新会话：和 Claude 分支一样标成「分支前」（按同 id、同正文认，不重复补）。
      if(isDshBranchView(session,opts)) nativeTurns=await withInheritedBranchTurns(args,deps,session,nativeTurns,{...(opts||{})},session?.transcriptPath||null);
      return {turns:nativeTurns,
        refreshedTurns,transcriptPath:session?.transcriptPath || null,
        error:null,source:nativeCodex.isCliProvider ? 'provider-cli' : nativeCodex.options?.kind && require('../../core/acp-profiles').isAcpKind(nativeCodex.options.kind) ? 'acp' : 'codex-app-server'};
    }
    const native = hubSessionId && sessionManager.getNativeClaude?.(hubSessionId);
    if (native) {
      const parseOpts = { limit: 50, fromTail: true, ...(opts || {}) };
      let history = [];
      const turns = native.transcript(opts?.nativeLive ? { tailRecords: 4 }
        : Number.isFinite(parseOpts.limit) && parseOpts.fromTail !== false ? { tailRecords: Math.max(4, parseOpts.limit) } : {});
      if (!opts?.nativeLive) {
        const file = native.historyPath();
        if (file) {
          const ownTurnOnly = session?.channelPrimary === 'structured' ? { messageIdsOwnTurnOnly: true } : {};
          const parsed = await runTranscriptParser(deps, 'claude', file, { ...native.historyExclusions(), ...ownTurnOnly, ...parseOpts }, parseClaudeTranscriptToTurns);
          history = parsed.turns || [];
        }
      }
      const live=require('../../core/claude-tool-details').compactClaudeTools(turns,{hubSessionId,threadId:native.sessionId});
      return { turns: applyTailLimit([...history, ...live].sort((a, b) => (a.ts || 0) - (b.ts || 0)), Number(parseOpts.limit), parseOpts.fromTail),
        transcriptPath: null, source: 'claude-stream-json', error: null };
    }
    const kind = session ? session.kind : inKind;
    // Public kind stays `deepseek` across the migration. A persisted Claude id
    // without a Codex id is the unambiguous marker for a pre-migration session;
    // it must keep using the Claude parser even when the live session is absent.
    const effectiveCcSessionId = (session && session.ccSessionId) || ccSessionId || null;
    const isLegacyDeepSeek = /^deepseek(?:-resume)?$/.test(String(kind || ''))
      && !!effectiveCcSessionId
      && !(session && session.codexSid);
    const runtimeKind = (session && session.transcriptKind)
      || (isLegacyDeepSeek ? 'deepseek-legacy' : kind);

    if(/^gemini(?:-resume)?$/.test(String(runtimeKind||''))){
      const bound=session||(hubSessionId?lookupSessionRecord(hubSessionId,deps)?.record:null);
      transcriptPath=bound?.transcriptPath||inPath||null;
      if(!transcriptPath)return {turns:[],transcriptPath:null,
        error:isFreshSession(session)?null:'Gemini 原生记录尚未绑定，请等待 CLI 启动'};
      const parseOpts={limit:50,fromTail:true,...opts,expectedSessionId:bound?.geminiChatId};
      const parsed=await runTranscriptParser(deps,'gemini',transcriptPath,parseOpts,
        require('../../core/gemini-transcript-parser').parseGeminiTranscriptToTurns);
      return {turns:parsed.turns,transcriptPath,error:null,source:'gemini-cli'};
    }

    if (isCodexCliKind(runtimeKind)) {
      const liveRolloutPath = hubSessionId ? transcriptTap.getCodexRolloutPath(hubSessionId) : null;
      const expectedCodexSid = session && session.codexSid ? session.codexSid : null;
      if (liveRolloutPath && validateCodexRolloutPath(liveRolloutPath, expectedCodexSid)) {
        transcriptPath = liveRolloutPath;
      }
      if (!transcriptPath && session && session.transcriptPath
        && validateCodexRolloutPath(session.transcriptPath, expectedCodexSid)) {
        transcriptPath = session.transcriptPath;
      }
      if (!transcriptPath && inPath && validateCodexRolloutPath(inPath, expectedCodexSid)) {
        transcriptPath = inPath;
      }
      if (!transcriptPath && session && session.codexSid) {
        const bySid = findCodexRolloutBySid(
          session.codexSid,
          session.codexSessionsRoot || defaultCodexSessionsRoot,
        );
        if (bySid && validateCodexRolloutPath(bySid, session.codexSid)) transcriptPath = bySid;
      }
      if (!transcriptPath && session && session.codexAllowMtimeFallback && session.cwd) {
        const byCwd = findCodexRolloutByCwd(
          session.cwd,
          session.codexSessionsRoot || defaultCodexSessionsRoot,
          { sinceMs: session.createdAt || Date.now() },
        );
        if (byCwd && validateCodexRolloutPath(byCwd)) transcriptPath = byCwd;
      }
      if (!transcriptPath) {
        if (isFreshSession(session)) {
          return { turns: [], transcriptPath: null, error: null };
        }
        return { turns: [], transcriptPath: null, error: 'codex rollout not found' };
      }
      if (hubSessionId && transcriptPath && session && session.transcriptPath !== transcriptPath) {
        updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
      }
      const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
      const parsed = await runTranscriptParser(deps, 'codex', transcriptPath, parseOpts, parseCodexRolloutToTurns);
      return {
        turns: await withInheritedBranchTurns(args, deps, session, parsed.turns, parseOpts, transcriptPath),
        transcriptPath,
        parseMs: parsed.meta.parseMs,
        parseCacheHit: !!parsed.meta.cacheHit,
        error: null,
      };
    }

    if (isKimiCliKind(runtimeKind)) {
      transcriptPath = (session && session.transcriptPath) || inPath || null;
      if (!transcriptPath && session && session.kimiSessionDir) {
        transcriptPath = require('path').join(session.kimiSessionDir, 'agents', 'main', 'wire.jsonl');
      }
      if (!transcriptPath) {
        return { turns: [], transcriptPath: null, error: isFreshSession(session) ? null : 'kimi wire transcript not found' };
      }
      if (hubSessionId && session && session.transcriptPath !== transcriptPath) {
        updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
      }
      const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
      const parsed = await runTranscriptParser(deps, 'kimi', transcriptPath, parseOpts, parseKimiWireToTurns);
      return {
        turns: await withInheritedBranchTurns(args, deps, session, parsed.turns, parseOpts, transcriptPath),
        transcriptPath,
        parseMs: parsed.meta.parseMs,
        parseCacheHit: !!parsed.meta.cacheHit,
        error: null,
      };
    }

    const record = session || (hubSessionId ? lookupSessionRecord(hubSessionId, deps)?.record : null);
    let codeagentProjects;
    try {
      codeagentProjects = require('../../core/codeagent-transcript-dirs').accountProjectsRoot(
        record, deps.dataDir || require('../../core/data-dir').getHubDataDir());
    } catch {
      return { turns: [], transcriptPath: null, error: 'CodeAgent account directory unavailable' };
    }
    // A hook can announce only session_id. Its history belongs to this session's
    // account, which may live outside ~/.cac (including pooled accounts).
    // 精简 / 标准卡片会话的记录可能只在卡片后台的独立目录（或其归档）里（core/codeagent-card-home.js）：账号目录找不到就到那两处找。
    const cardHomeDataDir = deps.dataDir || require('../../core/data-dir').getHubDataDir();
    const findBoundTranscript = id => codeagentProjects
      ? findTranscriptByCCSessionId(id, undefined, [codeagentProjects,
        ...require('../../core/codeagent-card-home').cardHistoryRoots(require('path').dirname(codeagentProjects), { dataDir: cardHomeDataDir })])
      : findTranscriptByCCSessionId(id);
    transcriptPath = record?.transcriptPath || null;
    if (!transcriptPath && inPath) {
      transcriptPath = inPath;
    }
    // 绑定的是账号目录里的一份、独立目录里却续写得更全（终端改回卡片后，卡片后台在独立目录里接着写；serve 不报记录路径）：读更全的那份。
    // 下面照常把绑定改到这份（前缀分支按同一相对位置换回账号目录核对，续接前 ensureResumable 把最全的一份放回账号目录）。

    if (codeagentProjects && record?.ccSessionId && !require('../../core/codeagent-prefix-branch').prefixBranch(record)) {
      try {
        const best = require('../../core/codeagent-card-home').bestSessionCopy({ configDir: require('path').dirname(codeagentProjects), dataDir: cardHomeDataDir,
          cwd: record.cwd, sessionId: record.ccSessionId });
        if (best && best.where !== 'real') {
          let boundSize = -1;
          try { boundSize = transcriptPath ? require('fs').statSync(transcriptPath).size : -1; } catch { boundSize = -1; }
          if (best.size > boundSize) transcriptPath = best.file;
        }
      } catch { /* 读不到就按原来的找法 */ }
    }
    if (codeagentProjects && transcriptPath && !require('fs').existsSync(transcriptPath)) {
      transcriptPath = findBoundTranscript(record?.ccSessionId || ccSessionId) || transcriptPath;
    }
    if (!transcriptPath && ccSessionId) {
      transcriptPath = findBoundTranscript(record?.ccSessionId || ccSessionId);
    }
    if (!transcriptPath && hubSessionId) {
      if (record && record.ccSessionId) {
        transcriptPath = findBoundTranscript(record.ccSessionId);
      }
    }
    const parseOpts = { limit: 50, fromTail: true, ...(opts && typeof opts === 'object' ? opts : {}) };
    const prefix = require('../../core/codeagent-prefix-branch').prefixBranch(record);
    // Main's saved child binding is authoritative even for a dormant session;
    // a stale renderer path must never select its parent's transcript.
    if (prefix) transcriptPath = record.transcriptPath || null;
    parseOpts.codeagent = require('../../core/ai-kinds').isCodeAgentKind(record?.kind || inKind);
    if (parseOpts.codeagent) parseOpts.codeagentCommandNames = require('../../core/codeagent-command-records')
      .commandNames(deps.dataDir || require('../../core/data-dir').getHubDataDir(), record?.codeagentPoolAccount || 'personal');
    if (String(record?.kind || inKind).replace(/-resume$/, '') === 'deepseek-acp'
      && transcriptPath && /[\\/]\.dsh[\\/]hub-events[\\/]/.test(transcriptPath)) {
      const dshTurns = require('../../core/dsh-cli-session').readDshCliTranscript(transcriptPath, parseOpts);
      return { turns: isDshBranchView(record, parseOpts) ? await withInheritedBranchTurns(args, deps, session, dshTurns, parseOpts, transcriptPath) : dshTurns,
        transcriptPath, source: 'provider-cli', error: null };
    }
    // Qwen Code 停在真实终端（2026-12-08）：读 qwen 自己的会话记录（会话目录里按编号找）；还没写出记录时显示空白、不报错。
    if (record && ((record.channelPrimary === 'structured' && record.channel === 'pty') || (!record.channelPrimary && String(record.acpProfileId || '').startsWith('qwen:') && record.acpSid))
      && String(record.kind || inKind).replace(/-resume$/, '') === 'qwen') {
      const qwen = require('../../core/qwen-acp-profile');
      const file = qwen.chatFile(deps.dataDir || require('../../core/data-dir').getHubDataDir(), hubSessionId, record.acpSid);
      if (!file) return { turns: [], transcriptPath: null, source: 'provider-cli', error: null };
      return { turns: qwen.readChatTranscript(file, record.acpSid, parseOpts), transcriptPath: file, source: 'provider-cli', error: null };
    }
    // 公司版 ZCode 停在真实终端（2026-12-12）：读会话目录里的钩子记录（提问与回答）；还没聊过时显示空白、不报错。
    if (record && String(record.kind || inKind).replace(/-resume$/, '') === 'glm' && String(record.acpProfileId || '').startsWith('zcode:')
      && !record.meetingId && ((record.channelPrimary === 'structured' && record.channel === 'pty') || !record.channelPrimary)) {
      const turns = require('../../core/zcode-acp-profile').readHookTranscript(deps.dataDir || require('../../core/data-dir').getHubDataDir(), hubSessionId, record.acpSid, record.cwd, parseOpts);
      return { turns, transcriptPath: null, source: 'provider-cli', error: null };
    }
    // ACP 卡片一族（opencode 等，core/acp-cli-families.js）最后停在卡片侧：读 Hub 的 ACP 历史库（和 Hermes 同一处）；读不到再按终端快照读。
    if (record && record.channelPrimary === 'structured' && record.channel !== 'pty' && require('../../core/acp-cli-families').isAcpCliKind(record.kind || inKind)) {
      const turns = require('../../core/acp-session').readStoredAcpTranscript({ id: hubSessionId, kind: String(record.kind || inKind).replace(/-resume$/, ''), cwd: record.cwd,
        profileId: record.acpProfileId, storeDir: require('node:path').join(deps.dataDir || require('../../core/data-dir').getHubDataDir(), 'acp-history') }, parseOpts);
      if (turns && turns.length) return { turns, transcriptPath: null, source: 'acp', error: null };
    }
    // opencode（2026-11-26）：休眠会话读 Hub 每轮结束另存的快照。
    if (String(record?.kind || inKind).replace(/-resume$/, '') === 'opencode' && transcriptPath && /transcript-ses_[A-Za-z0-9]+.json$/i.test(transcriptPath)) {
      return { turns: require('../../core/opencode-cli-session').readOpencodeCliTranscript(transcriptPath, parseOpts), transcriptPath, source: 'provider-cli', error: null };
    }
    // pi（r39）：休眠会话直接读 pi 自己的会话文件。
    if (String(record?.kind || inKind).replace(/-resume$/, '') === 'pi' && transcriptPath && /\.jsonl$/i.test(transcriptPath)) {
      return { turns: require('../../core/pi-cli-session').readPiCliTranscript(transcriptPath, parseOpts), transcriptPath, source: 'provider-cli', error: null };
    }
    // Hermes（2026-11-28）：卡片会话，记录在 Hub 的 ACP 历史库（<数据目录>/acp-history）；休眠时直接读它。
    if (String(record?.kind || inKind).replace(/-resume$/, '') === 'hermes' && record) {
      const turns = require('../../core/acp-session').readStoredAcpTranscript({ id: hubSessionId, kind: 'hermes', cwd: record.cwd,
        profileId: record.acpProfileId, storeDir: require('node:path').join(deps.dataDir || require('../../core/data-dir').getHubDataDir(), 'acp-history') }, parseOpts);
      if (turns) return { turns, transcriptPath: null, source: 'acp', error: null };
    }
    // Cards and native sessions share one projection; legacy DeepSeek-Claude keeps its parser.
    const nativeProjection = typeof deps.parseClaudeTranscriptToNativeTurns === 'function'
      && !/^deepseek-legacy/.test(String(runtimeKind || ''));
    // Cards show a preview of each tool result and read the rest on demand;
    // screenshots and long outputs stay in the transcript (transcript-tool-compact).
    const parseClaudeFile = (file, options) => nativeProjection
      ? runTranscriptParser(deps, 'claude-native', file, { ...options, compactToolOutputs: true }, deps.parseClaudeTranscriptToNativeTurns)
      : runTranscriptParser(deps, 'claude', file, options, parseClaudeTranscriptToTurns);
    // Account switch: until the fork writes its file, the conversation so far
    // is the previous one. The binding stays on the fork's own path.
    let runtimeHome = lineage.runtimeHomeOf(transcriptPath)
      || (lineage.isRuntimeHome(record?.claudeConfigDir) ? record.claudeConfigDir : null);
    if (prefix) runtimeHome = null;
    if (runtimeHome && !(transcriptPath && require('fs').existsSync(transcriptPath))) {
      const resting = lineage.restingTranscript(runtimeHome, transcriptPath);
      if (resting) {
        const parsed = await parseClaudeFile(resting, parseOpts);
        return { turns: await withAncestorTurns(parsed.turns, resting, parseOpts, parseClaudeFile), transcriptPath, error: null };
      }
    }
    if (!transcriptPath) {
      // 还没发过消息的分支：卡片先显示分支之前的对话（来自源会话），而不是空白。
      if (isUnsubmittedBranch(record)) {
        return { turns: await withInheritedBranchTurns(args, deps, session, [], parseOpts, null), transcriptPath: null, error: null };
      }
      return { turns: [], transcriptPath: null,
        error: isFreshSession(record) ? null : 'transcript not found' };
    }
    if (hubSessionId && transcriptPath && session && session.transcriptPath !== transcriptPath) {
      updateSessionTranscriptBinding(hubSessionId, { transcriptPath });
    }
    // Claude / CodeAgent 的 `--fork-session` 启动时 hook 就报上了分支自己的记录路径，
    // 但 CLI 第一轮才真正写这个文件。此前读它是 ENOENT，不是故障：先显示继承的源会话历史，
    // 文件出现后下一次刷新自然读到它（2026-10-13 公司版 CodeAgent 分支实测）。
    if (isUnsubmittedBranch(record, { allowBoundTranscript: true }) && !require('fs').existsSync(transcriptPath)) {
      return { turns: await withInheritedBranchTurns(args, deps, session, [], parseOpts, transcriptPath), transcriptPath, error: null };
    }
    const parseStartedAt = Date.now();
    const parsed = await parseClaudeFile(transcriptPath, parseOpts);
    if (prefix) return { turns: parsed.turns,
      transcriptPath, parseMs: parsed.meta.parseMs, parseCacheHit: !!parsed.meta.cacheHit, error: null };
    const turns = await withAncestorTurns(parsed.turns, transcriptPath, parseOpts, parseClaudeFile);
    return {
      turns: await withInheritedBranchTurns(args, deps, session, turns, parseOpts, transcriptPath),
      transcriptPath,
      parseMs: typeof parsed.meta.parseMs === 'number' ? parsed.meta.parseMs : Date.now() - parseStartedAt,
      parseCacheHit: !!parsed.meta.cacheHit,
      error: null,
    };
  } catch (err) {
    // Some CLIs bind the future transcript path at startup. Only a genuinely
    // unused launch may treat that specific missing-file race as empty history.
    if ((err?.code === 'ENOENT' || /^ENOENT\b/.test(String(err?.message || '')))
        && isFreshSession(hubSessionId ? sessionManager.getSession(hubSessionId) : null, { allowMissingTranscript: true })) {
      return { turns: [], transcriptPath, error: null };
    }
    return { turns: [], transcriptPath, error: err && err.message ? err.message : String(err) };
  }
}

// A switched session's earlier conversation lives in the files before the
// fork. Same conversation, so no 分支前 mark. Only as much as the window needs.
async function withAncestorTurns(turns, transcriptPath, parseOpts, parseFile) {
  const limit = Number(parseOpts.limit);
  const bounded = Number.isFinite(limit) && parseOpts.fromTail !== false;
  if (Number.isFinite(limit) && limit < BRANCH_INHERITANCE_MIN_LIMIT) return turns;
  if (bounded && turns.length >= limit) return turns;
  let merged = turns;
  for (const file of lineage.ancestorTranscripts(transcriptPath).reverse()) {
    if (bounded && merged.length >= limit) break;
    // The preserved tail appears in both files, so ask for more than the gap.
    const parsed = await parseFile(file, bounded ? { ...parseOpts, limit: limit - merged.length + ANCESTOR_OVERLAP_TURNS } : parseOpts);
    merged = lineage.prependAncestorTurns(parsed.turns || [], merged);
  }
  return applyTailLimit(merged, limit, parseOpts.fromTail);
}

async function parseSessionTranscript(args = {}, deps) {
  const result = await parseProviderTranscript(args, deps);
  if (!args.hubSessionId) return result;
  // After observing real history, never reinterpret its later disappearance as
  // the normal missing-file interval of a brand-new launch.
  if (result.turns?.length && deps.sessionManager.getSession(args.hubSessionId)?.freshLaunch === true) {
    deps.sessionManager.updateSessionMeta?.(args.hubSessionId, { freshLaunch: false });
  }
  const { commandTranscriptStore, mergeCommandTurns } = require('../../core/command-transcript-store');
  const path = require('path'), fs = require('fs');
  const dataDir = deps.dataDir || require('../../core/data-dir').getHubDataDir();
  const commands = deps.commandTranscriptStore || fs.existsSync(path.join(dataDir, 'command-transcript.sqlite'))
    ? (deps.commandTranscriptStore || commandTranscriptStore()).read(args.hubSessionId) : [];
  const kind = lookupSessionRecord(args.hubSessionId, deps)?.record.kind || args.kind;
  const limit = args.opts?.limit ?? 50;
  // A short result exhausted the provider history. Otherwise earlier pages
  // lack the suffix counts needed to align the complete command journal.
  const codeagentComplete = !args.opts?.offset && (limit === Infinity
    || (Number.isFinite(limit) && (result.turns?.length || 0) < limit));
  const codeagent = require('../../core/ai-kinds').isCodeAgentKind(kind);
  let turns = commands.length ? mergeCommandTurns(result.turns || [], commands,
    { ...args.opts, codeagent, codeagentComplete }) : result.turns;
  const submissionIds = [];
  if (codeagent) {
    const record = lookupSessionRecord(args.hubSessionId, deps)?.record;
    const policy = require('../../core/codeagent-command-records');
    turns = policy.projectCommandRecords(turns || [], { dataDir, sessionId: args.hubSessionId,
      transcriptPath: result.transcriptPath, manager: deps.sessionManager, submissionIds,
      names: policy.commandNames(dataDir, record?.codeagentPoolAccount || 'personal') });
  }
  return { ...result, turns, ...(codeagent ? { codeagentCommandSubmissionIds: submissionIds } : {}) };
}

// 卡片 Ctrl+F 与问题目录共用整段会话索引：和卡片同一条解析路径读全部回合、按卡片的显示合并规则成回合，
// 只回命中的回合 id / 用户提问摘要与位置（fromEnd 与界面分页「最近 N 张卡」同一口径）。
const transcriptSearchCache = require('../../core/transcript-search-index').createTranscriptSearchCache();
const transcriptSearchInflight = new Map();
async function loadTranscriptIndex(args = {}, deps) {
  const { buildSearchIndex } = require('../../core/transcript-search-index');
  const { plainWindowsPath } = require('../../core/plain-windows-path');
  const reqPath = args.transcriptPath ? plainWindowsPath(args.transcriptPath) : null;
  const key = String(args.hubSessionId || reqPath || '');
  // 若界面已经传来了新的记录路径（如刚补齐或分叉换文件），缓存命中时校验路径一致；未传时按上次解析实际读到的文件复用。
  let index = transcriptSearchCache.get(key, reqPath);
  if (index) return { index, cached: true };
  const inflightKey = `${key}|${reqPath || ''}|${args.ccSessionId || ''}`;
  // 连续敲字或同时查目录时上一次整段解析还没完：同 key 共用那一次，不并发重复解析；路径补齐后 key 变了不误复用旧 inflight。
  let pending = transcriptSearchInflight.get(inflightKey);
  if (!pending) {
    const printBefore = reqPath ? transcriptSearchCache.fingerprint(reqPath) : null;
    pending = (async () => {
      const result = await parseSessionTranscript({
        hubSessionId: args.hubSessionId,
        ccSessionId: args.ccSessionId,
        transcriptPath: args.transcriptPath,
        kind: args.kind,
        opts: { limit: Infinity, fromTail: true, includeBranchHistory: true },
      }, deps);
      if (result?.error && !(result.turns || []).length) return { error: result.error };
      // 结构化会话交接中暂时连不上时给的是「最后已知内容」（可能是空记录）：照常用但不缓存，空的当失败，
      // 避免把一份空索引当成整段历史长期复用。
      const transient = !!(result?.lastKnown || result?.connectionError);
      if (transient && !(result?.turns || []).length) {
        return { error: result.connectionError || 'history temporarily unavailable' };
      }
      const built = buildSearchIndex(require('../../renderer/simple-chat-display').displayChatTurns(result?.turns || []));
      if (transient) return { index: built };
      const file = result?.transcriptPath ? plainWindowsPath(result.transcriptPath) : (reqPath || null);
      transcriptSearchCache.set(key, file, built, file && file === reqPath && printBefore ? printBefore : undefined);
      return { index: built };
    })().finally(() => {
      if (transcriptSearchInflight.get(inflightKey) === pending) transcriptSearchInflight.delete(inflightKey);
    });
    if (key) transcriptSearchInflight.set(inflightKey, pending);
  }
  const built = await pending;
  if (built.error) return { error: built.error };
  return { index: built.index, cached: false };
}

async function searchSessionTranscript(args = {}, deps) {
  const { searchIndex } = require('../../core/transcript-search-index');
  const query = String(args.query || '').slice(0, 500);
  if (!query.trim()) return { totalTurns: 0, totalMatches: 0, hits: [], truncated: false };
  const started = Date.now();
  const loaded = await loadTranscriptIndex(args, deps);
  if (loaded.error) return { error: loaded.error, totalTurns: 0, totalMatches: 0, hits: [], truncated: false };
  const index = loaded.index;
  // 已加载到哪：界面给出页面上最早那张卡的回合 id，换算成离最新一条的位置；找不到就按已挂的卡片数估。
  const oldestAt = args.oldestLoadedId ? index.findIndex(entry => entry.id === String(args.oldestLoadedId)) : -1;
  const loadedFromEnd = oldestAt >= 0 ? index.length - 1 - oldestAt : Math.max(-1, (Number(args.loadedCount) || 0) - 1);
  return { ...searchIndex(index, query), loadedFromEnd, cached: loaded.cached, searchMs: Date.now() - started };
}

async function sessionQuestionIndex(args = {}, deps) {
  const { questionList } = require('../../core/transcript-search-index');
  const loaded = await loadTranscriptIndex(args, deps);
  if (loaded.error) return { error: loaded.error, totalTurns: 0, questions: [] };
  return { ...questionList(loaded.index), cached: loaded.cached };
}

function registerTranscriptIpc(ipcMain, deps) {
  require('../../core/codeagent-command-records').observeIdentitySwitches(deps.sessionManager);
  const {
    transcriptTap,
  } = deps;
  ipcMain.handle('codex-native:tool-result', (_event, reference = {}) => {
    const native=deps.sessionManager.getNativeCodex?.(reference.hubSessionId);
    if(!native?.readToolResult)throw Error('Codex 工具来源不可用，请重新载入会话');
    return native.readToolResult(reference);
  });
  ipcMain.handle('claude-native:tool-result', (_event, reference = {}) => {
    const native=deps.sessionManager.getNativeClaude?.(reference.hubSessionId);
    if(!native)throw Error('Claude 工具来源不可用，请重新载入会话');
    return require('../../core/claude-tool-details').readClaudeToolResult(native,reference);
  });

  const lastAssistantText = sessionId => {
    const nativeCodex = (deps.sessionManager.getNativeSession?.(sessionId) || deps.sessionManager.getNativeCodex?.(sessionId));
    if (nativeCodex) return nativeCodex.finalText();
    const native = deps.sessionManager?.getNativeClaude?.(sessionId);
    if (native) return native.transcript().filter(turn => turn.role === 'assistant').at(-1)?.text || null;
    return transcriptTap.getLastAssistantText(sessionId);
  };
  // 复制和反馈摘录用，去掉精要与详情的分界标记。
  ipcMain.handle('get-last-assistant-text', (_e, sessionId) => {
    const text = lastAssistantText(sessionId);
    return typeof text === 'string' ? require('../../core/brief-detail-split').stripDetailMarkers(text) : text;
  });

  ipcMain.handle('parse-session-transcript', async (_e, args = {}) => {
    return parseSessionTranscript(args, deps);
  });
  ipcMain.handle('search-session-transcript', async (_e, args = {}) => searchSessionTranscript(args, deps));
  ipcMain.handle('session-question-index', async (_e, args = {}) => sessionQuestionIndex(args, deps));
  ipcMain.handle('claude-transcript:tool-result', (_event, reference = {}) => readCompactedToolResult(reference));
}

module.exports = {
  parseSessionTranscript,
  searchSessionTranscript,
  sessionQuestionIndex,
  readCompactedToolResult,
  registerTranscriptIpc,
  runTranscriptParser,
};
