'use strict';
const { EventEmitter } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AcpClient } = require('../main/acp-client');
const { createNativeRuntime, reduceNativeRuntime, TERMINAL } = require('./codex-native-runtime');
const { SILENCE_MS, NO_REPLY, INTERRUPTED, CHECK_SETTINGS, timerResumeAt } = require('./session-warning');
const BACKEND = 'acp';
// 结果不明的那条消息不自动、不重复重发（只拦这一条，新消息照常发）。
const UNKNOWN_RESEND_REFUSED = '这条消息上次结果不明，不会自动重发；请先在卡片上核对';
// 提交记录里带着之前所有还没核对的结果不明消息（priorUnknown，列表）；每条只存自身，不再嵌套。
// 旧版存的是单个对象，读的时候一并转成列表。
function withoutPrior(submission) { const { priorUnknown, ...rest } = submission || {}; return rest; }
function priorUnknownList(submission) {
  const prior = submission?.priorUnknown;
  return (Array.isArray(prior) ? prior : prior ? [prior] : []).filter(item => item && item.id);
}
// 所有结果不明、还没核对的提交 ID：当前这条（若不明）加上 priorUnknown 里的每一条。
function unknownSubmissionIds(submission) {
  const ids = priorUnknownList(submission).map(item => item.id);
  if (submission?.status === 'unknown' && submission.id) ids.push(submission.id);
  return ids;
}

function ownsSubmission(turn, submission) {
  if (!submission) return false;
  if (submission.turnId) return turn.id === submission.turnId;
  return !!submission.id && turn.items?.some(item => item.type === 'userMessage' && item.clientId === submission.id);
}

// 恢复时即使已把显示记录按中断收尾，也不能将未核对的编号变成可以重发的消息。
function archiveUnknown(submission) {
  const prior = priorUnknownList(submission);
  if (submission?.id && !prior.some(item => item.id === submission.id)) {
    prior.push({ ...withoutPrior(submission), status: 'unknown' });
  }
  return prior;
}

function answerFromItems(items) {
  const all = [], afterTool = [];
  let sawTool = false;
  const ordered = [...items].sort((a, b) => (a.hubItemOrder ?? a.hubStartedAt ?? 0) - (b.hubItemOrder ?? b.hubStartedAt ?? 0));
  for (const item of ordered) {
    if (item.type === 'acpTool') {
      sawTool = true;
      afterTool.length = 0;
    } else if (item.type === 'agentMessage' && !item.hubFailureNotice && !item.id?.endsWith(':message:hub-exit')) {
      const text = item.text || '';
      all.push(text);
      if (sawTool) afterTool.push(text);
    }
  }
  if (!sawTool) return all.join('\n\n').trim();
  return afterTool.join('\n\n').trim() || all.findLast(text => text.trim())?.trim() || '';
}

// Output tokens for the turn speed. DSH and ZCode return them with the prompt
// result. Qwen does not; its own usage log in the isolated home records each
// call's output and API duration, which is exactly the generation time.
function acpTurnUsage(options, threadId, nativeResult, startedAt, completedAt, { tokenDetails = false } = {}) {
  const reported = nativeResult?.usage;
  if (Number.isSafeInteger(reported?.outputTokens) && reported.outputTokens >= 0) {
    const input = Number.isSafeInteger(reported.inputTokens) ? reported.inputTokens : 0;
    if (!tokenDetails) return { hubUsage: { input_tokens: input, output_tokens: reported.outputTokens } };
    // CodeAgent serve only: cache and reasoning tokens in Claude usage shape.
    // Output includes reasoning (reasoning_output_tokens is its subset), so the
    // speed divides all generated tokens by the generation time. Usage is
    // summed over every model call, so it is never the context occupancy.
    const ok = v => Number.isSafeInteger(v) && v >= 0;
    const reasoning = ok(reported.reasoningTokens) ? reported.reasoningTokens : 0;
    return { hubUsage: { input_tokens: input, output_tokens: reported.outputTokens + reasoning,
      ...(ok(reported.cacheReadTokens) ? { cache_read_input_tokens: reported.cacheReadTokens } : {}),
      ...(ok(reported.cacheWriteTokens) ? { cache_creation_input_tokens: reported.cacheWriteTokens } : {}),
      ...(reasoning ? { reasoning_output_tokens: reasoning } : {}), context_tokens: null } };
  }
  if (options.kind !== 'qwen' || !options.home || !threadId) return {};
  let inputTokens = 0, outputTokens = 0, activeMs = 0, calls = 0;
  // Qwen names the log by local month.
  const months = new Set([startedAt, completedAt].map(at => { const d = new Date(at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }));
  for (const month of months) {
    let raw = '';
    try { raw = fs.readFileSync(path.join(options.home, '.qwen', 'usage', `token-usage-${month}.jsonl`), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      // The monthly file is shared by many sessions. An escaped JSON string
      // may not contain the literal id, so only reject unambiguous misses.
      if (typeof threadId === 'string' && !line.includes(threadId) && !line.includes('\\')) continue;
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row.sessionId !== threadId || (row.source && row.source !== 'main')) continue;
      const at = Date.parse(row.timestamp);
      if (!(at >= startedAt && at <= completedAt + 1000)) continue;
      if (!Number.isSafeInteger(row.outputTokens) || !Number.isFinite(row.apiDurationMs)) return {};
      inputTokens += Number.isSafeInteger(row.inputTokens) ? row.inputTokens : 0;
      outputTokens += row.outputTokens; activeMs += row.apiDurationMs; calls++;
    }
  }
  return calls ? { hubUsage: { input_tokens: inputTokens, output_tokens: outputTokens },
    hubGeneration: { outputTokens, activeMs, calls, method: 'api-duration' } } : {};
}

// CLI 回放的 session/update 序列 → 轮次（按 user 消息分轮；同一 messageId 的分片拼起来，工具按 toolCallId 合并）。
// 没带 messageId 的 CLI（ACP 规范里可省）：紧挨着的同类分片算同一段，中间隔了别的更新才另起（审查 P2-3）。
function acpReplayTurns(log) {
  const turns = [];
  let cur = null;
  let prevKind = null;
  let segment = 0;
  const text = update => (update.content?.type === 'text' ? update.content.text || '' : '');
  for (const update of log || []) {
    const kind = update?.sessionUpdate;
    const continuing = prevKind === kind;
    if (!continuing) segment++;
    prevKind = kind;
    if (kind === 'user_message_chunk') {
      const mid = update.messageId || null;
      if (!cur || (mid ? cur.messageId !== mid : !continuing)) {
        cur = { messageId: mid, text: '', items: [{ key: 'user', type: 'userMessage', content: [{ type: 'text', text: '' }] }], index: new Map() };
        turns.push(cur);
      }
      cur.text += text(update);
      cur.items[0].content[0].text = cur.text;
      continue;
    }
    if (!cur) continue;
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const thought = kind === 'agent_thought_chunk';
      const key = (thought ? 'thought:' : 'message:') + (update.messageId || 'seg' + segment);
      let item = cur.index.get(key);
      if (!item) { item = { key, type: thought ? 'reasoning' : 'agentMessage', text: '' }; cur.index.set(key, item); cur.items.push(item); }
      item.text += text(update);
      if (thought) item.summary = [item.text];
    } else if ((kind === 'tool_call' || kind === 'tool_call_update') && update.toolCallId) {
      const key = 'tool:' + update.toolCallId;
      const prior = cur.index.get(key);
      const { sessionUpdate, ...rest } = update;
      const status = update.status === 'in_progress' || update.status === 'pending' ? 'inProgress' : update.status || prior?.status;
      const item = { ...(prior || {}), ...rest, key, type: 'acpTool', status, result: update.content || prior?.result, isError: update.status === 'failed' };
      if (prior) cur.items[cur.items.indexOf(prior)] = item; else cur.items.push(item);
      cur.index.set(key, item);
    }
  }
  // 回放是已结束的历史：还挂着「进行中」的工具按已结束显示（结果以 CLI 记录为准）。
  for (const turn of turns) for (const item of turn.items) if (item.type === 'acpTool' && item.status === 'inProgress') item.status = 'completed';
  return turns.map(({ messageId, text: t, items }) => ({ messageId, text: t, items }));
}

// DSH 的模型配置值形如 ["company-proxy","deepseek-v4.1-flash"]：取线路与模型名（解析不了按原值处理）。
function dshPair(v) { try { const a = JSON.parse(v); return Array.isArray(a) && a.length >= 2 ? a : null; } catch { return null; } }
function dshModelOf(v) { const a = dshPair(v); return a ? String(a[a.length - 1]) : String(v || ''); }
function dshRouteOf(v) { const a = dshPair(v); return a ? String(a[0]) : ''; }

class AcpSession extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.label = require('./native-ui-labels').nativeUiLabel({runtimeBackend:BACKEND,kind:options.kind});
    // connectingSince：开始连接的时刻，输入框状态行据此显示「正在启动 … 已用 N 秒」（绝不「没有响应」）。
    this.runtime = { ...createNativeRuntime(), epoch: (options.restoredRuntime?.epoch || 0) + 1, reason: '正在连接原生 Harness', connectingSince: Date.now() };
    this.threadId = null;
    this.items = new Map();
    this.history = new Map((options.forkHistory || []).map(turn=>[turn.id,structuredClone(turn)]));
    this.completed = new Map();
    this.receipts = new Map();
    this.contentRevision = 0;
    this.closed = false;
    this.storePath = options.storeDir && path.join(options.storeDir,
      createHash('sha256').update(options.id).digest('hex') + '.json');
    this.backstage = new (require('./acp-backstage').AcpBackstage)(this);
    this.promptQueue = new (require('./acp-prompt-queue').AcpPromptQueue)(this);
  }
  get pid() { return this.client?.proc?.pid || null; }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize() {}
  readBackstage(options) { return this.backstage.read(options); }
  async prepareBackstageExport() {
    let page;do {page=this.readBackstage({history:true,limit:1});await new Promise(resolve=>setImmediate(resolve));}while(page.historyMore);
  }
  print(text) { this.emit('data', String(text).replace(/\x1b|[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').replace(/\r?\n/g, '\r\n')); }
  apply(event) {
    const next = reduceNativeRuntime(this.runtime, { epoch: this.runtime.epoch, ...event }, this.label);
    if (next === this.runtime) return;
    const previous = this.runtime;
    if (event.type === 'disconnect' || (event.type === 'submission' && (event.submission?.status !== 'unknown' ||
        event.submission?.id !== previous.submission?.id || event.submission?.error !== previous.submission?.error))) {
      delete next.progressAfterUnknown;
    }
    this.runtime = next;
    this.emit('state', next, previous);
  }
  lifecycle(type, extra = {}) {
    this.emit('lifecycle', { type, hubSessionId: this.options.id, kind: this.options.kind,
      threadId: this.threadId, turnId: this.runtime.turnId, signalSource: BACKEND, ...extra });
  }
  async start() { if (!this.ready) this.ready = this._start(); return this.ready; }
  historyStore() {
    if (!this.storePath) return null;
    return this._historyStore ||= new (require('./acp-history-store').AcpHistoryStore)(this.storePath,
      { onFailure: error => this.streamSaveFailed(error) });
  }
  // 攒批写库失败：和逐段写时一样停下这条连接并报出来，不带着存不进去的历史继续跑。
  streamSaveFailed(error) {
    this.storageError = error;
    if (this.closed) return;
    if (this.client && !this.client.closed) this.client.fail(error);
    else this.emit('action-error', 'ACP 历史保存失败：' + error.message);
  }
  loadHistory({ recent = false, archive } = {}) {
    let omitted = 0;
    const saved = this.historyStore()?.read(saved => {
      // 套餐线路与 DeepSeek 备用线路是同一个会话换计费来源，视为同一配置域（core/token-plan-fallback.js）。
      if (saved.backend !== BACKEND || saved.kind !== this.options.kind
          || !require('./token-plan-fallback').sameProfileDomain(saved.profileId, this.options.profileId)
          || path.resolve(saved.cwd) !== path.resolve(this.options.cwd)) throw new Error('ACP 历史配置域不匹配');
    }, recent ? headers => {
      omitted = require('./native-history-cap').trimTurnMap(headers, { skip: this.active?.turnId || this.runtime.turnId });
    } : undefined, archive);
    if (!saved) return;
    this.saved = saved;
    this.history = new Map(saved.turns.map(turn => [turn.id, turn]));
    this.trimmedTurns = omitted;
    // A disposable archive reader already has the exact requested window.
    // Trimming it first would make a full export immediately reload it.
    if (!archive) this.trimHistory();
    this.receipts = new Map(saved.receipts || []);
    if (saved.submission) this.runtime.submission = saved.submission;
    if (!this.preservePending) this.promptQueue.restore(saved.pendingPrompts);
    else this.promptQueue.publish();
  }
  persist({ onlyTurn, metadataOnly = false, appendedItem } = {}) {
    if (!this.storePath || !this.threadId) return;
    const current = this.history.get(this.runtime.turnId);
    if (current) current.items = [...this.items.values()];
    // Normal send, acknowledgement, usage and completion only mutate one
    // turn. Keep the complete metadata and the same synchronous commit here.
    // Reconciliation, startup and history import still scan all live turns.
    const changed = onlyTurn && this.history.get(onlyTurn);
    try { this.historyStore().sync({ backend: BACKEND, kind: this.options.kind,
      profileId: this.options.profileId, cwd: this.options.cwd, sessionId: this.threadId,
      submission: this.runtime.submission, configOptions:this.configOptions,
      pendingPrompts:this.promptQueue.records,
      receipts: [...this.receipts], turns: metadataOnly ? [] : changed ? [changed] : [...this.history.values()] },
      appendedItem && {turnId:onlyTurn, item:appendedItem}); }
    catch (error) { this.storageError = error; throw error; }
  }
  async _start() {
    this.bootstrapping = true;
    try {
      this.loadHistory({ recent: true });
      const epoch = this.runtime.epoch;
      this.client = this.options.clientFactory ? this.options.clientFactory() : new AcpClient({ ...this.options.launch,
        capabilities: { elicitation: { form: {} } } });
      const client = this.client;
      const current = () => this.client === client && this.runtime.epoch === epoch && !this.closed;
      client.on('notification', message => {
        if (!current()) return;
        try { this.notification(message); } catch (error) { client.fail(error); }
      });
      client.on('request', message => {
        if (!current()) return;
        this.request(message).catch(error => client.fail(error));
      });
      client.on('dsh-plan-cancelled', requestId => {
        if (!current() || !this.active || !this.runtime.requests.some(r => r.id === requestId
          && (r.params?.dshPlanReview || r.params?.dshQuestions) && r.params.turnId === this.active.turnId)) return;
        this.apply({ type:'resolved', threadId:this.threadId, requestId });
      });
      client.on('diagnostic', text => {
        if (!current()) return;
        this.backstage.note(this.label+' stderr',text);
        this.emit('diagnostic', text);
      });
      client.on('disconnect', error => {
        if (!current()) return;
        // 后端进程真的退出了、这一轮还没结束：先记提交结果不明（可能已执行了一部分，不自动重发），再把这一轮收成
        // 「失败 · 后端已退出」，卡片不再一直「工作中」（2026-12-05）。Hub 主动关闭（kill 时 closed，上面 current() 已拦）、
        // 协议出错由 Hub 结束进程都不走这里；能自己重连核对这一轮的后端（CodeAgent-Lite）也不走这里。
        const exited = error.processExited && this.active && !this.active.cancelling && this.finalizeOnDisconnect !== false ? this.active : null;
        if (exited) {
          this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
          const id = exited.turnId + ':message:hub-exit';
          const item = { id, type: 'agentMessage', hubFailureNotice: true, text: require('./backend-exit-text').backendExitedText(this.label, error.message), hubStartedAt: Date.now() };
          this.items.set(id, item);
          exited.reject(error);
          // 这一行逐条落盘（和流式输出同一条路），重启会话或重开 Hub 后卡片上仍是这句原因。
          try { this.changed(item); this.finish(exited, 'failed', error.message); }
          catch (storageError) { this.emit('action-error', 'ACP 历史保存失败：' + storageError.message); }
        }
        this.apply({ type: 'disconnect', reason: error.message });
        try {this.promptQueue.hold('连接已断开，消息未发送');}
        catch(storageError){this.emit('action-error','待发送消息保存失败：'+storageError.message);}
        if (this.active) {
          clearTimeout(this.active.timer);
          clearTimeout(this.active.cancelTimer);
          this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
          this.active.reject(error);
          try { this.persist(); }
          catch (storageError) { this.emit('action-error', 'ACP 历史保存失败：' + storageError.message); }
        }
      });
      this.initialized = await client.start();
      this.capabilities = this.initialized.agentCapabilities || {};
      for(const server of this.options.mcpServers || []) {
        if(server.type && server.type!=='stdio' && !this.capabilities.mcpCapabilities?.[server.type])
          throw new Error('当前 Harness 不支持 MCP 传输：'+server.type+'（'+server.name+'）');
      }
      if (this.options.authMethod) await client.request('authenticate', { methodId: this.options.authMethod,
        ...(this.options.authMeta ? {_meta:this.options.authMeta} : {}) });
      // freshStart：零轮收紧后的重启，存盘里那个还没落盘的会话编号不用（新开，绑定后存盘随之更新）。
      const resumeId = this.options.resumeId || (this.freshStart ? null : this.saved?.sessionId);
      this.freshStart = false;
      // adoptResumeWhenEmpty：显示历史一轮都没有时（如 ZCode 卡片没聊过就切去终端、在终端里开了新会话），按要接回的编号接，存盘随之更新。
      const emptySaved = this.options.adoptResumeWhenEmpty === true && !(this.saved?.turns || []).length;
      if (this.options.resumeId && this.saved?.sessionId && this.options.resumeId !== this.saved.sessionId && !emptySaved) throw new Error('ACP 原生会话与显示历史身份不匹配');
      const method = resumeId ? this.capabilities.loadSession ? 'session/load'
        : this.capabilities.sessionCapabilities?.resume ? 'session/resume' : null : 'session/new';
      if (!method) throw new Error('该 Harness 未提供跨进程恢复，未新建会话替代');
      this.restoring = true;
      this.threadId = resumeId || null;
      const result = await client.request(method, { cwd: path.resolve(this.options.cwd),
        mcpServers: this.options.mcpServers || [], ...(resumeId ? { sessionId: resumeId } : {}) });
      if (!current()) throw new Error('ACP 初始化期间连接已变化');
      const sessionId = result.sessionId || resumeId;
      // 例外：CodeAgent serve 客户端已核实「后台把同一段对话续成了新编号」（result.rebound，core/codeagent-serve-client.js judgeLoadedIdentity），按新号绑定并落盘。
      const rebound = !!(resumeId && sessionId !== resumeId && result.rebound && this.options.profileId === 'codeagent-serve');
      if (!sessionId || (resumeId && sessionId !== resumeId && !rebound)) throw new Error('ACP 恢复返回了不同的会话 ID');
      this.threadId = sessionId;
      // 改绑后立刻把新号写进显示历史：下次接回时 resumeId（Hub 存的新号）与存盘号一致，不报「身份不匹配」。
      if (rebound) { if (this.options.resumeId) this.options.resumeId = sessionId; this.persist({ metadataOnly: true }); }
      this.restoring = false;
      for(const message of this.prebound || [])this.notification(message);
      this.prebound=[];
      if (resumeId && this.options.importReplayTurns) {
        try { this.importReplayTurns(this.replayLog || []); }
        catch (error) { this.replayImport = { state: 'failed', added: 0 }; this.backstage.note(this.label, '补回终端里的轮次失败：' + error.message); }
      }
      this.replayLog = null;
      this.configOptions = result.configOptions || [];
      this.models = result.models || null;
      this.modes = result.modes || null;
      // Resume recovers engine context; Hub's own event log recovers display.
      // An interrupted process's unfinished turn remains unresolved, never replayed.
      const open = [...this.history.values()].filter(turn => turn.status === 'inProgress');
      const uncertain = open.length > 0;
      this.apply({ type: 'snapshot', thread: { id: sessionId, status: { type: 'idle' }, turns: [] } });
      // 子类可按自己的证据（如 CodeAgent 会话记录）先把上次没结束的轮次收尾；收不了才报「结果不明」。
      const settled = this.settleUnfinishedOnResume && await this.settleUnfinishedOnResume({ uncertain });
      if (!current()) throw new Error('ACP 初始化期间连接已变化');
      const submission = this.runtime.submission;
      if (!settled && ['submitting', 'accepted'].includes(submission?.status) && open.some(turn => ownsSubmission(turn, submission))) {
        this.apply({ type: 'submission', submission: { ...submission, status: 'unknown', error: INTERRUPTED } });
      } else if (!submission && uncertain) {
        // 老存档只有历史，没有单独的发送记录。找回每条未完成消息的编号，只有末尾那条可能是当前故障。
        const pending = open.flatMap(turn => {
          const recorded = this.history.get(turn.id);
          if (!recorded || ['completed', 'failed'].includes(recorded.status) ||
              recorded.recoveryReason === 'serve_restart_not_delivered') return [];
          const user = turn.items?.find(item => item.type === 'userMessage' && !item.externalPrompt && item.clientId);
          return user ? [{ id: user.clientId, turnId: turn.id, submittedAt: turn.hubStartedAt,
            status: 'unknown', error: INTERRUPTED }] : [];
        });
        if (pending.length) {
          const latest = !settled && pending.at(-1).turnId === [...this.history.keys()].at(-1) ? pending.pop() : null;
          this.apply({ type: 'submission', submission: { ...latest, ...(pending.length ? { priorUnknown: pending } : {}) } });
        }
      }
      if (this.options.model) await this.configure({ model: this.options.model, effort: this.options.effort }, true);
      // DSH 恢复会话时，提问用的是会话里「上次选定」的模型，只有设思考强度才会改写这条记录；
      // 换了计费线路（Token Plan ↔ DeepSeek API）后旧模型名在新线路上不存在，所以按新线路的模型补设一次思考强度。
      if (resumeId && this.options.kind === 'deepseek-acp' && this.saved?.profileId && this.saved.profileId !== this.options.profileId) {
        const thought = this.configOptions.find(o => o.category === 'thought_level');
        const offered = (thought?.options || []).flatMap(o => o.options || [o]).map(o => o.value);
        const effort = offered.includes(this.options.effort) ? this.options.effort : offered.includes('high') ? 'high' : offered[0];
        if (effort) await this.configure({ effort }, true);
      }
      if(resumeId)for(const saved of this.saved?.configOptions || []) {
        // applyModeOnResume：模式按 Hub 记录的权限档设（下面一步），不先恢复上次进程里的旧模式（审查 P2-4）。
        if(!(saved.category==='thought_level' || (saved.category==='mode' && this.options.permissionPolicy!=='bypass' && !this.options.applyModeOnResume)))continue;
        // 换线路后（如 Token Plan → DeepSeek API）原档位可能不再提供：跳过并记一笔，不让旧档位卡住整个会话。
        const offered=this.configOptions.find(o=>o.id===saved.id)?.options?.flatMap(o=>o.options || [o]).some(o=>o.value===saved.currentValue);
        if(saved.category==='thought_level' && !offered){this.backstage.note(this.label,'未恢复思考强度 '+saved.currentValue+'：当前线路不提供');continue;}
        await this.configure({configId:saved.id,value:saved.currentValue},true);
      }
      // applyModeOnResume：权限档由 Hub 会话记录决定（ACP 卡片一族可中途切档），恢复时也按记录设一次，不沿用上次进程里的模式。
      // 中途可切档的卡片：启动时按记录的档设会话模式，和会话中切档走同一个方法（configOptions 或旧式 session/set_mode，都没有就报错）。
      if (this.options.permissionModes && this.options.defaultMode) await this.applyAgentMode(this.options.defaultMode, true);
      else if ((!resumeId || this.options.permissionPolicy==='bypass' || this.options.applyModeOnResume) && this.options.defaultMode) {
        const mode=this.configOptions.find(o=>o.category==='mode');
        if(!mode && this.options.permissionPolicy==='bypass')throw new Error('原生 Harness 未提供可确认的完全权限模式');
        if(mode)await this.configure({configId:mode.id,value:this.options.defaultMode},true);
      }
      // 只用旧式 modes（session/set_mode）报权限档的 Harness（Hermes）：按启动档设一次；进程重启后模式不保留，恢复时也要设。
      if (this.options.sessionModeId && this.modes?.currentModeId !== this.options.sessionModeId) {
        if (!this.modes?.availableModes?.some(m => m.id === this.options.sessionModeId)) throw new Error('原生 Harness 未提供权限模式：' + this.options.sessionModeId);
        await client.request('session/set_mode', { sessionId, modeId: this.options.sessionModeId });
        this.modes = { ...this.modes, currentModeId: this.options.sessionModeId };
      }
      // CodeAgent serve 不回 configOptions：没设过模型时用连接上确定的模型，界面与旁问才读得到当前模型。
      if (!this.currentModel && this.options.profileId === 'codeagent-serve' && typeof client?.model === 'string' && client.model) this.currentModel = client.model;
      this.bootstrapping = false;
      this.emit('bound', { threadId: sessionId, cwd: this.options.cwd, model: this.shownModel(),
        capabilities: this.capabilities, configOptions: this.configOptions });
      const context=[...this.history.values()].findLast(turn=>turn.contextUsage)?.contextUsage;
      if(context)this.emit('usage',{last:{totalTokens:context.used},modelContextWindow:context.size});
      this.persist();
      this.print('\n'+require('./native-ui-labels').nativeOpeningBanner({runtimeBackend:BACKEND,kind:this.options.kind})+'\n');
      return result;
    } catch (error) {
      this.bootstrapping = false;
      this.client?.close();
      // Intentional cleanup emits its own generic disconnect; retain the
      // actual startup failure after closing the child process.
      this.apply({ type: 'disconnect', reason: this.startFailureReason(error) });
      this.startCancelRequested = false;
      throw error;
    }
  }
  // 启动没成功的人话原因（输入框状态行旁边就是「核对连接」按钮，点了重新启动）：用户取消、握手超时单独说清，其余保留原文。
  startFailureReason(error) {
    const name = this.label || 'AI';
    if (this.startCancelRequested) return `已取消启动 ${name}；点「重新启动」可再试`;
    const timeout = /^ACP 请求超时：(initialize|session\/(?:new|load|resume))/.exec(String(error?.message || ''));
    if (timeout) {
      const sec = Math.round((Number(error.timeoutMs) || Number(this.options.launch?.timeoutMs) || 30000) / 1000);
      return `${name} 启动超时：${sec} 秒没有响应（电脑很忙或程序卡住了）；点「重新启动」再试`;
    }
    return String(error?.message || error || name + ' 没能启动');
  }
  // 启动中取消（输入框停止按钮）：结束这次启动的子进程，状态落到「已取消启动」，不留一直「正在启动」。
  cancelStart() {
    if (this.active || this.runtime.connection !== 'connecting' || !this.bootstrapping) return false;
    this.startCancelRequested = true;
    // 计数给等着启动的发送（send）和子类（CodeAgent serve 不把它当 serve 故障）认「是用户取消的」（并入 main，负责人 #793）。
    this.startCancelSeq = (this.startCancelSeq || 0) + 1;
    // 被取消的这条连接与这次启动：子类据此不把随后的断线当故障自动重连 / 改回终端（复核 d97355388 P1-1）；
    // 之后的发送撞上这次启动的失败时报「已取消启动…点重新启动」，不露「进程已退出」（P1-3）。reconnect 时清掉。
    this.startCancelledClient = this.client;
    this.startCancelledReady = this.ready;
    this.client?.close();
    return true;
  }
  acknowledge(options = {}) {
    const active = this.active;
    if (!active) return;
    const preserveUnknown = options.preserveUnknown === true && this.runtime.submission?.status === 'unknown';
    if (active.accepted) {
      if (!preserveUnknown && this.runtime.submission?.id === active.id && (this.runtime.submission.status === 'unknown' || this.runtime.submission.error)) {
        const { error: _ignored, ...restSub } = this.runtime.submission;
        this.apply({ type: 'submission', submission: { ...restSub, status: 'accepted', turnId: active.turnId } });
      }
      return;
    }
    active.accepted = true;
    clearTimeout(active.timer);
    this.apply({ type: 'started', threadId: this.threadId, turn: { id: active.turnId } });
    if (!preserveUnknown) {
      const { error: _ignored, ...restSub } = this.runtime.submission || {};
      this.apply({ type: 'submission', submission: { ...restSub, status: 'accepted', turnId: active.turnId } });
    }
    const result = { ok: true, sendStatus: 'ok', mode: BACKEND, acknowledgementSource: BACKEND,
      threadId: this.threadId, turnId: active.turnId, acknowledgementTurnId: active.turnId, clientSubmissionId: active.id, enterAttempts: 0 };
    this.receipts.set(active.id, { digest: active.digest, result });
    this.persist({ onlyTurn: active.turnId });
    this.lifecycle('prompt-submitted', { text: active.text, clientSubmissionId: active.id, submittedAt: active.at });
    this.lifecycle('turn-start', { startedAt: active.at });
    active.resolve(result);
  }
  changed(item, persistence) {
    this.contentRevision++;
    try {
      if (item) this.historyStore()?.deferItem(this.active.turnId, item, persistence);
      else this.persist(persistence);
    } catch (error) { this.storageError = error; throw error; }
    // Consumers request the latest content on their existing coalesced path.
    this.emit('items');
  }
  noteProgress() {
    const r = this.runtime;
    if (!this.active || r.connection !== 'connected' || r.submission?.status !== 'unknown' || r.submission.id !== this.active.id ||
        r.progressAfterUnknown === this.active.id || this.active.cancelling) return;
    // 新进度只收起旧提示。是否已完成仍由 finish 在记录写入成功之后判断。
    this.runtime = { ...r, progressAfterUnknown: this.active.id, revision: r.revision + 1 };
    this.emit('state', this.runtime, r);
  }
  notification(message) {
    if(this.restoring && !this.threadId && message.method==='session/update') {
      (this.prebound ||= []).push(message);return;
    }
    if (message.method !== 'session/update' || message.params?.sessionId !== this.threadId) return;
    const update = message.params.update;
    // 接回时 CLI 回放的历史（session/load）：开了 importReplayTurns 的先记下，接回后把卡片里没有的尾部轮次补进卡片历史。
    if (update && this.restoring && this.options.importReplayTurns) { (this.replayLog ||= []).push(update); return; }
    if (!update || this.restoring) return; // Replay must not create a second live turn.
    if (update.sessionUpdate === 'config_option_update') {
      this.configOptions = update.configOptions || [];
      if(!this.bootstrapping && !this.configuring)this.emit('bound',{threadId:this.threadId,configOptions:this.configOptions});
      return;
    }
    if (update.sessionUpdate === 'available_commands_update') { this.commands = update.availableCommands || []; return; }
    if (!this.active) return; // Late events cannot enter the next turn.
    if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) this.noteProgress();
    this.acknowledge({ preserveUnknown: true });
    let changedItem, toolEdge = false;
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') {
      if (update.content?.type !== 'text') throw new Error('ACP 返回未支持的输出内容类型：' + update.content?.type);
      const thought = update.sessionUpdate === 'agent_thought_chunk';
      const key = update.messageId || (thought ? 'thought' : 'message') + ':' + this.segment;
      const id = this.active.turnId + ':' + (thought ? 'thought:' : 'message:') + key;
      const item = this.items.get(id) || { id, type: thought ? 'reasoning' : 'agentMessage', text: '', hubStartedAt: Date.now(), hubItemOrder: this.items.size };
      item.text += update.content.text;
      if (thought) { item.summary = [item.text]; item.hubLastAt = Date.now(); }
      this.backstage.chunk(this.active.turnId,item,update.content.text);
      this.items.set(id, item);
      changedItem = item;
      this.print(update.content.text);
    } else if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      if (!update.toolCallId) throw new Error('ACP 工具更新缺少 ID');
      const id = this.active.turnId + ':tool:' + update.toolCallId;
      const prior = this.items.get(id) || { id, type: 'acpTool', hubStartedAt: Date.now(), hubItemOrder: this.items.size };
      const now = Date.now(), ended = ['completed', 'failed'].includes(update.status);
      // 登记、（授权后）真正开始执行、结束这三个时刻当场进库，中途进度攒批。
      toolEdge = !this.items.has(id) || ended || (update.status === 'in_progress' && prior.hubRunningAt == null);
      this.items.set(id, { ...prior, ...update, id, type: 'acpTool',
        status: update.status === 'in_progress' || update.status === 'pending' ? 'inProgress' : update.status || prior.status,
        result: update.content || prior.result, isError: update.status === 'failed',
        // Speed timing: a pending tool may still be streaming its arguments.
        hubRunningAt: prior.hubRunningAt ?? (update.status === 'in_progress' ? now : ended ? prior.hubStartedAt : undefined),
        ...(ended ? { hubCompletedAt: prior.hubCompletedAt ?? now } : {}) });
      if (update.sessionUpdate === 'tool_call') this.segment++;
      changedItem = this.items.get(id);
      this.backstage.item(this.active.turnId,changedItem,false);
    } else if (update.sessionUpdate === 'usage_update') {
      const turn=this.history.get(this.active.turnId);
      if(Number.isFinite(update.used) && update.used>=0 && Number.isFinite(update.size) && update.size>0) {
        turn.contextUsage={used:update.used,size:update.size};turn.items=[...this.items.values()];
        try { this.historyStore()?.deferTurn(turn); } catch (error) { this.storageError = error; throw error; }
      }
      this.emit('usage', { last: { totalTokens: update.used }, modelContextWindow: update.size });
      return;
    } else if (update.sessionUpdate === 'plan') {
      this.items.set(this.active.turnId + ':plan', { id: this.active.turnId + ':plan', type: 'acpPlan', entries: update.entries });
      changedItem = this.items.get(this.active.turnId + ':plan');
      this.backstage.item(this.active.turnId,changedItem,false);
    }
    if (changedItem) this.changed(changedItem, { now: toolEdge });
  }
  async request(message) {
    let p = message.params || {};
    if (p.sessionId !== this.threadId || !this.active || this.restoring) {
      return this.client.respond(message.id, null, { code: -32602, message: 'No active session turn' });
    }
    if (!['session/request_permission','elicitation/create'].includes(message.method)) {
      return this.client.respond(message.id, null, { code: -32601, message: 'Unsupported ACP client method: ' + message.method });
    }
    if (this.active.cancelling) return this.client.respond(message.id, this.cancelResponse(message));
    this.acknowledge({ preserveUnknown: true });
    if (this.runtime.submission?.status === 'unknown') this.noteProgress();
    // Explicit user-selected full access. Real questions still need user input.
    // 会话中可切权限档的卡片（ACP 卡片一族，options.permissionModes）：不提供也不代选「始终允许」——它会被 CLI 记在进程里，
    // 之后收紧到「每步确认 / 只读规划」也照样放行（审查 P1-1，真实 opencode 复现）。只读规划下改文件类请求由 Hub 直接拒绝兜底。
    const switchable = !!this.options.permissionModes && message.method==='session/request_permission' && !p.toolCall?._meta?.qwenQuestions;
    // 有「允许一次」才去掉「始终允许」（只给了始终允许的 CLI 仍要能批准；那时用过就记下，收紧档位时重启进程清掉它的记忆）。
    if (switchable && Array.isArray(p.options) && p.options.some(o=>o.kind==='allow_once')) p = { ...p, options: p.options.filter(o=>o.kind!=='allow_always') };
    // 权限请求里没带工具类别的 CLI（Kimi Code：kind 只在先到的 tool_call 更新里）：按同一 toolCallId 的工具卡取类别。
    const toolKind = p.toolCall?.kind || (p.toolCall?.toolCallId && this.items.get(this.active.turnId + ':tool:' + p.toolCall.toolCallId)?.kind) || null;
    // 只读规划兜底拒绝的工具类别：缺省只拒改文件；Kimi 的 plan 模式不拦命令，它的卡片把执行、删除、移动也一并拒掉（options.planRejectKinds）。
    const planReject = Array.isArray(this.options.planRejectKinds) ? this.options.planRejectKinds : ['edit'];
    // 声明了只读白名单（options.planAllowKinds，Qwen：read / search / think）的：白名单外一律拒，含切模式、联网、other 与没带类别的（审查 P1-3）。
    const planAllow = Array.isArray(this.options.planAllowKinds) ? this.options.planAllowKinds : null;
    const planBlocked = planAllow ? !planAllow.includes(toolKind) : planReject.includes(toolKind);
    if (switchable && this.options.permissionPolicy==='plan' && planBlocked) {
      const reject=(p.options || []).find(o=>o.kind==='reject_once') || (p.options || []).find(o=>/^reject/.test(String(o.kind || '')));
      const active=this.active,client=this.client,epoch=this.runtime.epoch;
      const outcome=reject ? {outcome:{outcome:'selected',optionId:reject.optionId}} : {outcome:{outcome:'cancelled'}};
      return client.respond(message.id,outcome,null,response =>
        this.active!==active || active.cancelling || this.client!==client || this.runtime.epoch!==epoch || this.closed
          ? this.cancelResponse(message) : response);
    }
    // 「自动允许改文件」（ACP 卡片一族，core/acp-cli-families.js）：改文件类工具自动允许，其余仍交给卡片确认。
    // 自动改文件只认工作目录里的文件：请求或工具卡带的路径有一条落在工作目录外就交卡片确认；CLI 不报路径时，
    // 声明了 acceptEditsNeedsPaths 的（Kimi：写、改文件都接受工作目录外的绝对路径）也交卡片确认（审查 P1-3）。
    const autoAllow = this.options.permissionPolicy==='bypass'
      || (this.options.permissionPolicy==='acceptEdits' && toolKind==='edit' && this.editInsideCwd(p.toolCall));
    if(autoAllow && !p.toolCall?._meta?.forceConfirmation && message.method==='session/request_permission'
        && !p.toolCall?._meta?.qwenQuestions) {
      const allow=(p.options || []).find(o=>o.kind==='allow_once') || (p.options || []).find(o=>o.kind==='allow_always');
      if(!allow)throw new Error('原生权限请求没有允许选项，无法按完全权限执行');
      if (switchable && allow.kind==='allow_always') this.alwaysGranted = true;
      const active=this.active,client=this.client,epoch=this.runtime.epoch;
      return client.respond(message.id,{outcome:{outcome:'selected',optionId:allow.optionId}},null,response =>
        this.active!==active || active.cancelling || this.client!==client || this.runtime.epoch!==epoch || this.closed
          ? this.cancelResponse(message) : response);
    }
    const planReview = message.method === 'elicitation/create' && p.dshPlanReview && String(message.id).startsWith('dsh-plan:');
    this.apply({ type: 'request', threadId: this.threadId, request: { ...message,
      params: { ...p, threadId: this.threadId, turnId: this.active.turnId,
        reason: planReview ? '请确认计划' : p.dshQuestions ? '请回答问题' : p.toolCall?.title || '原生工具请求权限' } } });
  }
  // 按哪个模型判断能不能看图：默认是会话当前模型；CodeAgent 卡片自己把图交给看图模型，见 codeagent-serve-session.js。
  get imageModel() { return this.currentModel; }
  // 对外（会话记录、下拉、configure 返回）报的模型：Qwen 卡片带 Hub 线路前缀（hub-company/<模型>），和下拉项 id 同一写法，
  // 否则连上 / 切思考档后会话记录变成裸名，下拉按线路过滤和当前项勾选都失效（2026-12-17 审查 P1-1）。其余 kind 原样。
  shownModel() {
    const model = this.currentModel;
    if (this.options?.kind !== 'qwen' || !model || /^hub-[a-z]+\//.test(String(model))) return model;
    const line = (/^(hub-[a-z]+)\//.exec(String(this.options.hubModel || '')) || [])[1];
    return line ? line + '/' + model : model;
  }
  // 图片附件从不拦消息（2026-12-04）：客户端未声明接收或超上限的图片不作为附件，原文照常作为文字发出；说明挂在这条用户卡片下。
  _planAttachments(text,options) {
    // ACP advertises images once per host. Recheck the session's model even
    // for a message queued before a switch to a text-only model.
    const imageModels=this.options?.dshImageModels;
    if(imageModels && !imageModels.includes(this.imageModel || this.options.model))
      return {...options,attachments:[],imageNote:'',imagesPlanned:true};
    if(options.imagesPlanned)return options;
    const A=require('./acp-attachments');
    const plan=A.planImages(options.attachments || A.imagePaths(text),this.imageModel,this.capabilities);
    return {...options,attachments:plan.attach,imageNote:plan.note || options.imageNote || '',imagesPlanned:true};
  }
  async send(text, options = {}) {
    const cancelSeq = this.startCancelSeq || 0;
    try {
    if(this.storageError)throw new Error('ACP 历史保存失败：'+this.storageError.message);
    await this.start();
    if (options.shouldSubmit && !options.shouldSubmit()) throw new Error('消息已取消，未发送');
    if(typeof text!=='string' || !text.trim())throw new Error('消息不能为空');
    options=this._planAttachments(text,options);
    if(this.closed || this.runtime.connection!=='connected')throw new Error('ACP 未连接');
    if(this.storageError)throw new Error('ACP 历史保存失败：'+this.storageError.message);
    // 正在停止 / 配置正在确认是几秒内自己结束的过渡态：标 busy-transient，输入框据此排队、就绪后自动发（提示盘点 S28）。
    if(this.active?.cancelling)throw Object.assign(new Error('正在停止，请等待原生会话确认'),{ notSent: true, code: 'busy-transient' });
    if(this.configuring)throw Object.assign(new Error('原生配置尚未确认'),{ notSent: true, code: 'busy-transient' });
    if(this.runtime.configurationError)throw new Error('原生配置尚未确认');
    // 上一条结果不明时只防它被重发（同一提交 ID 再来一律拒）；用户新打的消息照常发，旧轮可能还在跑就按排队机制排在它后面。
    if(options.clientSubmissionId && unknownSubmissionIds(this.runtime.submission).includes(options.clientSubmissionId))
      throw new Error(UNKNOWN_RESEND_REFUSED);
    }catch(error){
      // 这条在等启动时用户取消了启动（cancelStart）：另起一个错误标 startCancelled，群聊据此按「已停止（成员还没收到这条）」结算。
      // 不在原错误上打标：启动失败的错误对象会被之后每次 start() 复用，下一条就会冒充「已停止」。
      if ((this.startCancelSeq || 0) !== cancelSeq) throw Object.assign(new Error(error?.message || String(error)), { notSent: true, startCancelled: true, cause: error });
      // 用户早先取消了启动、还没点「重新启动」：说清是取消了启动（runtime.reason），不报底层的「进程已退出」（复核 d97355388 P1-3）。
      if (this.startCancelledReady && this.ready === this.startCancelledReady && this.runtime.reason)
        throw Object.assign(new Error(this.runtime.reason), { notSent: true, startCancelledEarlier: true, cause: error });
      error.notSent=true;throw error;}
    // Commands keep their native command semantics; they are never silently queued.
    if(text.trimStart().startsWith('/'))return this._send(text,options);
    return this.promptQueue.submit(text,options);
  }
  confirmationDelay(id) {
    const active = this.active;
    if (this.closed || !active?.ackDeadlineAt || active.accepted || active.cancelling ||
        (id && id !== active.id) || this.runtime.submission?.id !== active.id ||
        this.runtime.submission.status !== 'submitting') return 0;
    // 等本条自己的确认计时器先结算，包括排队和唤醒后的顺延。
    const wake = timerResumeAt(active, active.ackDeadlineAt);
    return Math.max(0, Math.max(active.ackDeadlineAt, wake + (this.options.ackTimeoutMs || SILENCE_MS)) - Date.now() + 1);
  }
  async _send(text, options = {}) {
    if (this.storageError) throw new Error('ACP 历史保存失败，请处理存储问题后恢复：' + this.storageError.message);
    await this.start();
    options=this._planAttachments(text,options);
    if (typeof text === 'string' && text.trimStart().startsWith('/')) {
      const command=text.trim().split(/\s+/)[0].slice(1);
      if(['new','clear','fork','resume','login','logout'].includes(command)) throw new Error('请使用 Hub 会话菜单管理上下文与账号');
      if(command==='model') {
        const model=text.trim().split(/\s+/)[1];if(model)await this.configure({model});
        const commandOutput='当前套餐模型：'+this.currentModel;
        return {ok:true,mode:'acp-command',sendStatus:'ok',commandOutput};
      }
      if(command==='quota')return {ok:true,mode:'acp-command',sendStatus:'ok',
        commandOutput:require('./token-plan-fallback').isDeepSeekRouteProfile(this.options.profileId)
          ? '阿里云百炼 Token Plan 额度已用完，本会话临时改用 DeepSeek API（按量计费）；额度重置后发下一条消息时自动切回套餐。'
          : this.options.kind === 'deepseek-acp'
            ? '当前使用阿里云百炼 Token Plan。套餐余量见侧栏用量；用完后本会话会自动改用 DeepSeek API（需在设置里配置 DeepSeek Key）。'
            : '当前使用阿里云百炼 Token Plan。套餐余量见侧栏用量；用完后等重置，本会话不改走 API。'};
      if(command==='status' || command==='help') {
        const commandOutput=command==='status' ? `${this.options.kind} · ${this.currentModel}\n原生会话：${this.threadId}\n套餐：${this.options.profileId}`
          : '原生命令：'+(this.commands || []).map(c=>'/'+c.name+' '+(c.description || '')).join('\n');
        this.print(commandOutput+'\n');return {ok:true,mode:'acp-command',sendStatus:'ok',commandOutput};
      }
    }
    const id = options.clientSubmissionId || randomUUID();
    if (unknownSubmissionIds(this.runtime.submission).includes(id)) throw Object.assign(new Error(UNKNOWN_RESEND_REFUSED), { notSent: true });
    const digest = createHash('sha256').update(JSON.stringify([text, options.attachments || []])).digest('hex');
    if (this.receipts.has(id)) {
      const previous = this.receipts.get(id);
      if (previous.digest !== digest) throw new Error('同一提交 ID 的正文或附件已变化');
      return previous.result;
    }
    if (this.active) {
      if (this.active.id === id && this.active.digest === digest) return this.active.ack;
      throw new Error('原生 Harness 当前轮次尚未结束');
    }
    if (this.closed || this.runtime.connection !== 'connected') throw new Error('ACP 未连接');
    if(this.configuring)throw Object.assign(new Error('原生配置正在确认，请稍后发送'),{ notSent: true, code: 'busy-transient' });
    if(this.runtime.configurationError)throw new Error(this.runtime.configurationError);
    const unknownPrior = this.runtime.submission?.status === 'unknown' ? this.runtime.submission : null;
    if (typeof text !== 'string' || !text.trim()) throw new Error('消息不能为空');
    const prompt = [{ type: 'text', text }];
    for (const attachment of options.attachments || []) {
      if (attachment.type === 'localImage') {
        const ext = path.extname(attachment.path).toLowerCase();
        const mimeType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[ext];
        if (!mimeType) throw new Error('不支持的图片类型');
        prompt.push({ type: 'image', mimeType, data: fs.readFileSync(attachment.path).toString('base64') });
      } else if (attachment.type === 'image' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(attachment.url || '')) {
        const [header, data] = attachment.url.split(',');
        prompt.push({ type: 'image', mimeType: header.slice(5, header.indexOf(';')), data });
      } else throw new Error('不支持的 ACP 附件，未发送消息');
    }
    const turnId = randomUUID(), at = Date.now();
    const beforeRuntime=this.runtime;
    options.beforeStart?.();
    const externalPrompt = options.externalPrompt === true;
    const requireTranscriptIdentity = options.requireTranscriptIdentity === true;
    this.items = new Map([[turnId + ':user', { id: turnId + ':user', type: 'userMessage', clientId: id,
      ...(externalPrompt ? { externalPrompt } : {}),
      content: [{ type: 'text', text },...(options.attachments || [])], hubStartedAt: at, ...(options.imageNote ? { hubNotice: options.imageNote } : {}) }]]);
    this.segment = 0;
    this.history.set(turnId, { id: turnId, status: 'inProgress', model:this.currentModel, hubStartedAt: at, items: [...this.items.values()] });
    if (requireTranscriptIdentity) this.history.get(turnId).requireTranscriptIdentity = true;
    // 新提交继承之前所有还没核对的结果不明消息，连续几条不明都各留一个核对入口。
    const priorUnknown = unknownPrior ? archiveUnknown(unknownPrior) : priorUnknownList(this.runtime.submission);
    this.apply({ type: 'submission', submission: { id, digest, submittedAt: at, status: 'submitting', ...(priorUnknown.length ? { priorUnknown } : {}) } });
    let resolve, reject;
    const ack = new Promise((yes, no) => { resolve = yes; reject = no; });
    const active = { id, digest, text, turnId, at, ack, resolve, reject, externalPrompt };
    this.active = active;
    // The RPC is in flight even before the first model delta. Keep Stop
    // available during long prefill; the separate receipt remains submitting.
    this.apply({ type:'started',threadId:this.threadId,turn:{id:turnId} });
    try {this.persist({ onlyTurn: turnId });}
    catch(error) {
      error.notSent=true;
      this.active=null;this.history.delete(turnId);
      this.runtime={...beforeRuntime,revision:this.runtime.revision+1,submission:{id,digest,status:'rejected',error:error.message,...(priorUnknown.length ? { priorUnknown } : {})}};  // 落盘失败回滚时保留全部待核对的旧消息（含刚才那条结果不明的）
      this.emit('state',this.runtime);throw error;
    }
    options.onDurable?.({ turnId, threadId: this.threadId, startedAt: at });
    this.backstage.item(turnId,this.items.get(turnId+':user'),true);
    const ackTimeoutMs = this.options.ackTimeoutMs || SILENCE_MS;
    const ackExpired = () => {
      if (this.active !== active || active.accepted || this.closed || active.cancelling) return;
      // 子类确认连接仍活着（事件流在、服务端已收下）时只顺延，不判结果不明。
      const wake = timerResumeAt(active, active.ackDeadlineAt);
      const extendMs = Math.max(wake + ackTimeoutMs - Date.now(), this.ackStillAlive?.(active, ackTimeoutMs) || 0);
      if (extendMs > 0) {
        active.ackDeadlineAt = Date.now() + extendMs;
        active.timer = setTimeout(ackExpired, extendMs);
        active.timer.unref?.();
        return;
      }
      const error = new Error(NO_REPLY);
      this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
      reject(error);
      try { this.promptQueue.hold('提交结果待核对，消息未发送');this.persist(); }
      catch (storageError) { this.client.fail(storageError); this.emit('action-error', storageError.message); }
    };
    active.ackDeadlineAt = Date.now() + ackTimeoutMs;
    active.timer = setTimeout(ackExpired, ackTimeoutMs);
    this.client.request('session/prompt', { sessionId: this.threadId, prompt, ...(externalPrompt ? { externalPrompt } : {}),
      ...(requireTranscriptIdentity && this.options.kind === 'codeagent' ? { requireTranscriptIdentity } : {}) }, 0).then(result => {
      if (this.active !== active || this.closed) return;
      // 若当前 submission 处于 unknown，不在 finish() 落盘前抢先发布 accepted；等 finish() 持久化成功后再一次性收敛（#2899）。
      this.acknowledge({ preserveUnknown: this.runtime.submission?.status === 'unknown' });
      const status = result.stopReason === 'end_turn' ? 'completed' : result.stopReason === 'cancelled' ? 'interrupted' : 'failed';
      this.finish(active, status, status === 'failed' ? '原生执行停止：' + result.stopReason : null,result);
    }, error => {
      if (this.active !== active || this.closed) return;
      if (error.uncertain) {
        clearTimeout(active.cancelTimer);
        this.apply({ type: 'disconnect', reason: error.message });
        this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: error.message } });
        active.reject(error);
        clearTimeout(active.timer);
        this.persist();
      } else {
        active.emptyRejection = error.emptyRejection === true && active.accepted && !active.cancelling
          && !active.externalPrompt && this.runtime.submission?.status === 'accepted'
          && this.items.size === 1 && this.items.has(active.turnId + ':user');
        active.reject(error);
        this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'rejected', error: error.message } });
        this.finish(active, 'failed', error.message);
      }
    }).catch(error => { this.client.fail(error); this.emit('action-error', error.message); });
    return ack;
  }
  finish(active, status, error, nativeResult) {
    clearTimeout(active.timer);
    clearTimeout(active.cancelTimer);
    const providerFinal = Boolean(nativeResult);
    if (this.runtime.turnId !== active.turnId) this.apply({ type: 'started', threadId: this.threadId, turn: { id: active.turnId } });
    const completedAt = Date.now();
    const answerText = typeof nativeResult?.answerText === 'string' ? nativeResult.answerText : this.answerText();
    const turn = { ...this.history.get(active.turnId), status, items: [...this.items.values()], hubCompletedAt: completedAt, error,
      answerText,
      ...acpTurnUsage(this.options, this.threadId, nativeResult, active.at, completedAt, { tokenDetails: this.reportsTokenDetails === true }) };
    this.history.set(active.turnId, turn);
    try { this.persist({ onlyTurn: active.turnId }); }
    catch (storageError) {
      // Recovery must keep the unfinished turn visible; never publish completion
      // before its durable record exists.
      this.history.set(active.turnId, { ...turn, status:'inProgress', hubCompletedAt:undefined, error:undefined });
      throw storageError;
    }
    // 落盘成功且收到明确终态（带 nativeResult 的服务端终态，或 completed/interrupted 终态；非进程意外退出兜底 failed）
    // 且对应本条 submission 时，收敛 unknown 并清滞留 error（#2899）。
    const convergeUnknown = providerFinal || status === 'completed' || status === 'interrupted';
    if (convergeUnknown && this.runtime.submission?.status === 'unknown'
        && (!this.runtime.submission.id || this.runtime.submission.id === active.id)) {
      const { error: _ignored, ...restSub } = this.runtime.submission;
      this.apply({ type: 'submission', submission: { ...restSub, status: 'accepted', turnId: active.turnId } });
    }
    this.completed.set(active.turnId, { text: this.finalText(), answerText, status, completedAt, error, clientSubmissionId: active.id });
    this.trimHistory();
    this.backstage.completed(turn,nativeResult);
    this.apply({ type: 'completed', threadId: this.threadId, turn: { id: active.turnId, status, ...(providerFinal ? { providerFinal: true } : {}), ...(error ? { error: { message: error } } : {}) } });
    this.lifecycle(status === 'completed' ? 'turn-complete' : status === 'interrupted' ? 'turn-aborted' : 'turn-error',
      { text: this.finalText(), answerText, clientSubmissionId: active.id,
        ...(active.emptyRejection ? { emptyRejection: true } : {}),
        externalPrompt: active.externalPrompt, completedAt, finality: 'provider_final', message: error, durationMs: completedAt - active.at });
    this.active = null;
    // The completed turn was committed above, before notifying listeners.
    this.changed(null, { metadataOnly: true });
    if(status!=='completed')this.promptQueue.hold('上一轮未正常完成，请确认后发送');
    else this.promptQueue.schedule();
  }
  finalText() { return this.blocks().map(block => block.text).join('\n\n'); }
  answerText() { return answerFromItems(this.items.values()); }
  submissionTurnId(clientSubmissionId) {
    if (!clientSubmissionId) return null;
    const matches = turn => turn.items?.some(item =>
      item.type === 'userMessage' && !item.externalPrompt && item.clientId === clientSubmissionId);
    const recent = [...this.history.values()].findLast(matches);
    if (!this.trimmedTurns || (recent && (recent.status !== 'inProgress' || recent.id === this.active?.turnId))) return recent?.id || null;
    return this.fullHistory().findLast(matches)?.id || null;
  }
  recordedTurn(turnId) {
    const live = this.history.get(turnId);
    if (live || !this.trimmedTurns) return live;
    try { return this.historyStore()?.readTurn(turnId); }
    catch { return this.fullHistory().find(turn => turn.id === turnId); }
  }
  async readOutcome(turnId) {
    if (!turnId) return null;
    const turn = this.recordedTurn(turnId);
    const user = turn?.items?.find(item => item.type === 'userMessage');
    const result = this.completed.get(turnId) || (turn && TERMINAL.has(turn.status) ? {
      text: (turn.items || []).filter(i=>i.type==='agentMessage').map(i=>i.text || '').join('\n\n'),
      answerText: turn.answerText ?? answerFromItems(turn.items || []),
      status: turn.status, completedAt: turn.hubCompletedAt, error: turn.error,
      recoveryReason: turn.recoveryReason,
      ...(typeof turn.promptDelivered === 'boolean' ? { promptDelivered: turn.promptDelivered } : {}),
    } : null);
    if (!result) return null;
    return {hubSessionId:this.options.id,threadId:this.threadId,turnId,signalSource:BACKEND,
      clientSubmissionId: user?.clientId, externalPrompt: user?.externalPrompt === true,
      ...result,abortedAt:result.completedAt,message:result.error,errorInfo:result.error,finality:'provider_final'};
  }
  blocks() { return [...this.items.values()].filter(item => item.type === 'agentMessage').map(item => ({
    type: 'text', text: item.text, id: item.id, itemId: item.id, threadId: this.threadId,
    turnId: this.active?.turnId || this.runtime.turnId, phase: 'message', ts: item.hubStartedAt })); }
  readTranscript(options = {}) {
    if (options.limit === 0) return [];
    const needFull = (this.trimmedTurns || 0) > 0 && !options.latestTurn && (
      options.turnId ? !this.history.has(options.turnId)
        : (!Number.isFinite(options.limit) || options.fromTail === false || options.limit > this.history.size));
    let sourceTurns;
    if (!needFull) sourceTurns = [...this.history.values()];
    else if (options.turnId) sourceTurns = [this.recordedTurn(options.turnId)].filter(Boolean);
    else if (options.fromTail === false && Number.isSafeInteger(options.limit) && options.limit > 0 &&
        options.limit < this.history.size && this._historyStore?.turns.size >= options.limit) {
      // The writer's ordinal index spans all turns, including evicted ones.
      sourceTurns = [];
      for (const id of this._historyStore.turns.keys()) {
        const turn = this.recordedTurn(id);
        if (!turn) { sourceTurns = this.fullHistory(); break; }
        sourceTurns.push(turn);
        if (sourceTurns.length === options.limit) break;
      }
    } else sourceTurns = this.fullHistory();
    const turnById = needFull ? new Map(sourceTurns.map(turn => [turn.id, turn])) : this.history;
    let turns = options.turnId ? [turnById.get(options.turnId)].filter(Boolean)
      : options.latestTurn ? sourceTurns.slice(-1) : sourceTurns;
    // A coalesced live refresh may span several completed DSH turns. Include
    // the previous turn's final state too, without paging disk history.
    if (this.options.kind === 'deepseek-acp' && options.latestTurn && options.dshSinceTurnId) {
      const from = sourceTurns.findIndex(turn => turn.id === options.dshSinceTurnId);
      const to = options.turnId ? sourceTurns.findIndex(turn => turn.id === options.turnId) : sourceTurns.length - 1;
      if (from >= 0 && to > from) turns = sourceTurns.slice(from, to + 1);
    }
    // Each ACP turn has at least its user card. Select candidate turns before
    // converting large tool histories; slicing cards afterwards is too late.
    if(Number.isFinite(options.limit) && options.limit>0) turns = options.fromTail===false
      ? turns.slice(0,options.limit) : turns.slice(-options.limit);
    const cards = require('./codex-native-transcript').nativeTranscriptTurns(this.threadId,
      turns.map(turn => turn.id === this.active?.turnId ? { ...turn, items: [...this.items.values()] } : turn))
      .map(card => ({ ...card, source: BACKEND, kind: this.options.kind,
        ...(card.role==='assistant' ? (()=>{
          const turn=turnById.get(card.providerTurnId),context=turn?.contextUsage;
          let failureView;
          if(this.options.kind==='deepseek-acp' && this.live?.retrying && this.live.turnId===turn?.id)
            failureView={dshRetrying:true,displayMessages:card.displayMessages.map(m=>
              m.itemId===this.live.retryItem ? {...m,displayVisibility:'body'} : m)};
          if(this.options.kind==='deepseek-acp' && turn?.status==='failed'){
            const partial=turn.items?.some(i=>i.hubFailureNotice && i.id?.endsWith(':message:partial'));
            const exit=turn.items?.find(i=>i.hubFailureNotice && i.id?.endsWith(':message:hub-exit'));
            const dshFailure=require('./dsh-turn-outcome').cardFailure(turn.error,partial,!!exit,this.options.dshRouteKind);
            if(dshFailure)failureView={dshFailure};
            // The partial reply already carries the exit warning. Don't also
            // render the same exit as a progress item. Keep history intact.
            if(partial && exit)failureView.displayMessages=card.displayMessages.filter(m=>m.itemId!==exit.id);
          }
          // 已结束的轮带上只含最终回答的 answerText（调工具前后的独白不算），后台功能读终态时优先用它（core/feature-agent-finals.js）。
          const answer=turn && TERMINAL.has(turn.status) ? (typeof turn.answerText==='string' ? turn.answerText : answerFromItems(turn.items || [])) : null;
          return {...failureView,
            ...(this.options.kind==='deepseek-acp' && !this.importedCards?.length && require('./dsh-turn-outcome').forkAnswerId(turn) ? {dshForkable:true} : {}),
            ...(turn?.model ? {model:turn.model}:{}),...(context ? {usage:{...card.usage,context_tokens:context.used,context_window:context.size}}:{}),
            ...(typeof answer==='string' && answer.trim() ? {answerText:answer}:{})};
        })():{}),
        ...(card.toolCalls ? {toolCalls:card.toolCalls.map(tool=>{
          const shown={...(options.toolPreviews && tool.input.type==='acpTool'
            ? require('./acp-tool-preview').toolPreview(tool,{hubSessionId:this.options.id,threadId:this.threadId,turnId:card.providerTurnId}) : tool),
          name:tool.input.title || (tool.input.type==='acpPlan' ? '执行计划' : tool.input.kind || tool.name)};
          // CodeAgent-Lite 归一过的工具按 Claude 工具名显示（diff、改动文件标签、待办清单）。
          // DSH supplies the successful edit arguments, but no ACP diff block.
          // Read them before preview truncation and expose only bounded display lines.
          const item = tool.input;
          if (this.options.kind === 'deepseek-acp' && item.type === 'acpTool' &&
              item.status === 'completed' && !item.isError && !item.hubTool) {
            const args = item.rawInput;
            const write = item.title === 'write' && typeof args?.content === 'string';
            const edit = item.title === 'edit' && typeof args?.old_string === 'string' && typeof args?.new_string === 'string';
            if ((write || edit) && typeof args.file_path === 'string' && args.file_path && this.options.cwd) {
              const file_path = path.resolve(this.options.cwd, args.file_path);
              const diff = require('./claude-edit-diff').editDiff(write ? 'Write' : 'Edit', { ...args, file_path });
              if (diff) return { ...shown, editDiff: diff, dshFileChange: true };
            }
          }
          return shown.input?.hubTool ? require('./acp-tool-preview').hubToolView(shown) : shown;
        })} : {}) }));
    return options.limit >= 0 ? options.fromTail === false ? cards.slice(0, options.limit) : cards.slice(-options.limit) : cards;
  }
  readToolResult({threadId,turnId,itemId}) {
    if(threadId!==this.threadId)throw new Error('工具详情不属于当前原生会话');
    const turn = turnId === this.active?.turnId ? null : this.recordedTurn(turnId);
    const item=turnId===this.active?.turnId ? this.items.get(itemId)
      : turn?.items.find(item=>item.id===itemId);
    if(!item || item.type!=='acpTool')throw new Error('工具详情不存在，请重新载入会话');
    const result=item.result ?? item.content ?? item.error;
    return typeof result==='string' ? result : result==null ? '' : JSON.stringify(result,null,2);
  }
  async reply(requestId, result, epoch) {
    if (epoch !== this.runtime.epoch || this.runtime.connection !== 'connected') throw new Error('ACP 权限来自旧连接');
    const request = this.runtime.requests.find(r => r.id === requestId);
    if (!request || request.params.turnId !== this.active?.turnId || this.active.cancelling) throw new Error('ACP 权限请求已失效');
    const active = this.active, client = this.client;
    let revoked = false;
    const respond = async response => {
      await client.respond(requestId, response, null, value => {
        revoked = this.active !== active || active.cancelling || this.runtime.epoch !== epoch || this.closed;
        return revoked ? this.cancelResponse(request) : value;
      });
      if (revoked) throw new Error('ACP 权限请求已失效：轮次已停止');
    };
    if (request.method === 'elicitation/create') {
      const response = require('./acp-elicitation').validateElicitation(result, request.params.requestedSchema);
      await respond(response);
      this.apply({ type: 'resolved', threadId: this.threadId, requestId });
      return { ok: true };
    }
    const outcome = result?.outcome;
    if (!outcome || (outcome.outcome !== 'cancelled' && !(outcome.outcome === 'selected'
      && request.params.options?.some(option => option.optionId === outcome.optionId)))) throw new Error('ACP 权限选择无效');
    const questions = ['qwen', 'codeagent'].includes(this.options.kind) && request.params.toolCall?._meta?.qwenQuestions;
    let answers;
    if (questions && outcome.outcome === 'selected' && request.params.options.find(o=>o.optionId===outcome.optionId)?.kind.startsWith('allow')) {
      answers = result.answers;
      if (!answers || questions.some((q,index)=>typeof answers[String(index)]!=='string' || !answers[String(index)].trim())) throw new Error('请填写每个问题的回答');
      if (Object.keys(answers).some(key=>!/^\d+$/.test(key) || Number(key)>=questions.length)) throw new Error('未知提问字段');
    }
    if (this.options.permissionModes && outcome.outcome === 'selected'
        && request.params.options?.find(option => option.optionId === outcome.optionId)?.kind === 'allow_always') this.alwaysGranted = true;
    await respond({ outcome, ...(answers ? {answers} : {}) });
    this.apply({ type: 'resolved', threadId: this.threadId, requestId });
    return { ok: true };
  }
  cancelResponse(request) {
    return request.method === 'elicitation/create' ? { action:'cancel' } : { outcome:{ outcome:'cancelled' } };
  }
  async interrupt() {
    if (this.cancelStart()) return { ok: true, cancelledStart: true };
    if (!this.active || this.runtime.connection !== 'connected') throw new Error('没有可确认的 ACP 活跃轮次');
    const active = this.active, client = this.client;
    if (active.cancelling) return { ok:true, pending:true };
    const requests = [...this.runtime.requests];
    // Fence both incoming requests and approvals already queued for writing
    // before any await or state callback can yield control to another action.
    active.cancelling = true;
    clearTimeout(active.timer);
    const timeoutMs = this.options.cancelTimeoutMs || 15000;
    active.cancelTimer = setTimeout(() => {
      if (this.active !== active || this.client !== client || this.closed) return;
      client.fail(Object.assign(new Error('ACP 停止未在期限内得到确认；结果未知，请核对原生记录，不会自动重发'), { cancelTimedOut: true }));
    }, timeoutMs);
    this.apply({ type:'cancelling', threadId:this.threadId, turnId:active.turnId, deadlineAt:Date.now() + timeoutMs });
    // 历史存不进去也要先让后端停下：取消请求照发，写库失败放到后面报。
    let saveError = null;
    try {
      this.promptQueue.hold('已停止，其他排队消息也已保留，可确认后发送');
      this.persist();
    } catch (error) { saveError = error; }
    try {
      const cancel = client.notify('session/cancel', { sessionId:this.threadId });
      // An already queued reply owns its incoming ID and has a write-time
      // revocation guard. Do not send a duplicate response for that ID.
      const replies = requests.filter(request => client.incoming.has(request.id))
        .map(request => client.respond(request.id, this.cancelResponse(request)));
      await Promise.all([cancel, ...replies]);
    } catch (error) { client.fail(error); throw error; }
    if (saveError) { this.streamSaveFailed(saveError); throw saveError; }
    return { ok: true, pending: true };
  }
  // 同一会话在别处（如 CLI 自己的终端）聊过的轮次：接回时按 CLI 回放的历史补进卡片（ACP 卡片一族，options.importReplayTurns）。
  // 只补卡片最后一轮之后的部分（终端轮次总在卡片最后一轮之后），不往中间插：历史库按首次写入定顺序，中间插会乱序。
  // 卡片历史为空（会话从终端开始）时全部补入；卡片有历史却在回放里对不上，不补（宁缺勿错）。返回补入的轮数。
  // requireLast：卡片最后一轮（有文字的）必须在回放里对上才补（CodeAgent 按会话记录补轮次时用，宁缺勿错）。
  importReplayTurns(log, { requireLast = false } = {}) {
    // 结果记在 replayImport：ok 补上了（或无需补）；skipped 对不上没补；failed 出错。交接适配器据此决定待发箱能不能自动核对。
    this.replayImport = { state: 'ok', added: 0 };
    const replay = acpReplayTurns(log);
    if (!replay.length) return 0;
    const norm = value => String(value || '').replace(/\s+/g, ' ').trim();
    // requireLast（CodeAgent 按记录补）：两侧都先拆掉 Hub 包装（规则、附件块）再比，卡片里存的可能是带包装的原文（R22 P1-2）。
    const unwrap = requireLast ? value => require('./synthetic-user-filter').splitHubEnvelopes(value).text : value => value;
    const textOf = turn => norm(unwrap((turn.items || []).filter(i => i.type === 'userMessage').flatMap(i => i.content || []).filter(c => c.type === 'text').map(c => c.text || '').join(' ')));
    const hub = [...this.history.values()];
    let from = 0;
    if (hub.length) {
      // 卡片轮次按先后在回放里逐个往前找（找最早的同文那一轮），同一句短话（如「继续」）出现多次也不会对到终端里那一轮上；
      // 回放里找不到的卡片轮（没送到 CLI、带附件改写过）跳过。卡片最后 3 轮里至少有一轮对上才认，否则不补（宁缺勿错）。
      let at = 0, lastMatched = -1, lastHubMatched = -1;
      hub.forEach((turn, index) => {
        const text = textOf(turn);
        if (!text) return;
        for (let k = at; k < replay.length; k++) if (norm(replay[k].text) === text) { lastMatched = k; lastHubMatched = index; at = k + 1; break; }
      });
      const lastWithText = hub.findLastIndex(turn => !!textOf(turn));
      if (lastMatched < 0 || lastHubMatched < hub.length - 3 || (requireLast && lastHubMatched !== lastWithText)) { this.replayImport = { state: 'skipped', added: 0 }; return 0; }
      from = lastMatched + 1;
    }
    let added = 0;
    const model = this.options.hubModel || this.currentModel || this.options.model || null;
    for (const r of replay.slice(from)) {
      const id = 'replay-' + (r.messageId || randomUUID());
      if (this.history.has(id)) continue;
      // 显示用的时间取补入时刻（回放不带时间）；待发箱核对不认补入的轮次（importedFrom），不会把旧话当成交接后新发的。
      const at = Date.now();
      const items = r.items.map(item => ({ ...item, id: id + ':' + item.key, key: undefined, hubStartedAt: at }));
      this.history.set(id, { id, status: 'completed', model, hubStartedAt: at, hubCompletedAt: at, importedFrom: 'replay', items });
      added++;
    }
    if (added) { this.trimHistory(); this.persist(); }
    this.replayImport = { state: 'ok', added };
    return added;
  }
  // 会话中切权限档（ACP 卡片一族，core/session-permission-switch.js live-acp）：options.permissionModes 给出每一档的
  // { policy, agentMode }。policy 是 Hub 代答权限请求的方式（只改本进程，立即生效）；agentMode 是 CLI 自己的会话模式，
  // 经 session/set_config_option（category=mode）或旧式 session/set_mode 设，CLI 确认后才算切成。回合进行中不切。
  // 设 CLI 的会话模式：优先 configOptions(category=mode)，回落旧式 session/set_mode；两样都没有就报错，不静默停在可写模式。
  async applyAgentMode(modeId, starting = false) {
    const option = this.configOptions.find(o => o.category === 'mode');
    if (option) {
      if (option.currentValue !== modeId) await this.configure({ configId: option.id, value: modeId }, starting);
      return;
    }
    if (this.modes?.availableModes?.some(m => m.id === modeId)) {
      if (this.modes.currentModeId !== modeId) {
        await this.client.request('session/set_mode', { sessionId: this.threadId, modeId });
        this.modes = { ...this.modes, currentModeId: modeId };
      }
      return;
    }
    throw new Error('原生 Harness 未提供会话模式：' + modeId);
  }
  // 自动改文件档的路径检查：路径都在工作目录里（按已存在的上级目录取真实路径，防链接逃逸）才算。
  editInsideCwd(toolCall) {
    const tool = toolCall?.toolCallId && this.active ? this.items.get(this.active.turnId + ':tool:' + toolCall.toolCallId) : null;
    const locations = [...(toolCall?.locations || []), ...(tool?.locations || [])].map(l => l?.path).filter(p => typeof p === 'string' && p);
    if (!locations.length) return !this.options.acceptEditsNeedsPaths;
    if (!this.options.cwd) return false;
    // 取不到真实路径的一段：若它本身存在（悬空的符号链接 / junction，指向的目标还不存在），不往上回退猜，判为不在目录内交卡片确认。
    const real = target => {
      let dir = path.resolve(this.options.cwd, target), rest = [];
      for (;;) {
        try { return path.join(fs.realpathSync.native(dir), ...rest.reverse()); }
        catch {
          try { fs.lstatSync(dir); return null; } catch {}
          const up = path.dirname(dir); if (up === dir) return path.join(dir, ...rest.reverse()); rest.push(path.basename(dir)); dir = up;
        }
      }
    };
    const root = real(this.options.cwd);
    if (!root) return false;
    return locations.every(target => {
      if (/^~(?:[\\/]|$)/.test(target)) return false; // ~ 由 CLI 自己展开到家目录，Hub 不按工作目录相对路径猜
      const resolved = real(target);
      if (!resolved) return false;
      const rel = path.relative(root, resolved);
      return rel === '' || (!!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
    });
  }
  async setPermissionMode(mode) {
    const plan = this.options.permissionModes?.[mode];
    if (!plan) throw new Error('这个工具在卡片里没有这一档权限');
    await this.start();
    if (this.active) throw new Error('AI 正在回答，等这一轮结束再切权限');
    // 用过「始终允许」后收紧到每步确认 / 只读规划：CLI 进程里记着那条放行规则，重启进程（按原会话接回）清掉它再设模式。
    // 族自带的换档准备（Kimi：按新档重写会话专属配置里的权限规则，规则变了要重启进程才生效）。
    const previous = { mode: this.options.permissionMode, policy: this.options.permissionPolicy, agentMode: this.options.defaultMode };
    const restart = typeof this.options.prepareMode === 'function' && this.options.prepareMode(mode) === 'restart';
    if ((this.alwaysGranted && ['ask', 'plan'].includes(plan.policy)) || restart) {
      this.options.permissionPolicy = plan.policy;
      this.options.defaultMode = plan.agentMode || this.options.defaultMode;
      this.alwaysGranted = false;
      // 还没聊过一轮：CLI 可能还没把会话落盘（Qwen 0.29.6 首条消息前 session/load 报 Resource not found），新开一个会话（审查 P1-1）。
      if (this.history.size === 0 && this.options.freshRestartWhenEmpty === true) this.freshRestart = true;
      try { await this.reconnect(); }
      catch (error) {
        // 没切成：档位回到原来的（族的配置也按原档重写），不显示成已切换。
        this.options.permissionPolicy = previous.policy; this.options.defaultMode = previous.agentMode;
        try { if (typeof this.options.prepareMode === 'function' && previous.mode) this.options.prepareMode(previous.mode); } catch (_) {}
        throw error;
      }
    } else if (plan.agentMode) await this.applyAgentMode(plan.agentMode);
    this.options.permissionPolicy = plan.policy;
    this.options.defaultMode = plan.agentMode || this.options.defaultMode;
    this.options.permissionMode = mode;
    this.persist();
    return { permissionMode: mode, policy: plan.policy, agentMode: plan.agentMode || null };
  }
  async configure({ model, effort, configId, value:configValue }, starting = false) {
    if (!starting) await this.start();
    // Hermes 的模型编号是「custom:<模型>」，公司网关的模型名可能带 /：只对它放宽，仍不收 ..。
    const modelOk = (this.options.kind === 'hermes' || this.options.relaxedModelNames === true) ? /^[A-Za-z0-9][A-Za-z0-9._:/()@+-]{0,127}$/.test(model) && !String(model).includes('..') : /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(model);
    if(model && !modelOk)throw new Error('套餐 profile 不允许切到其他供应商命名空间');
    if (this.active) throw new Error('请等待当前轮次结束后修改模型');
    if(this.configuring)throw new Error('正在确认上一项配置');
    this.configuring=true;
    try {
    // Qwen Code 卡片：下拉项带 Hub 线路前缀（hub-company/<模型>，core/qwen-acp-profile.js qwenModelOptions），qwen 自己只认裸模型名；
    // 同线路去掉前缀再下发，跨线路（qwen 进程里没有那条线路的模型）直接说明要新建会话（2026-12-17：以前一律「Harness 未提供配置值」）。
    let wireModel = model;
    if (model && this.options.kind === 'qwen' && /^hub-[a-z]+\//.test(model)) {
      const at = model.indexOf('/');
      const line = String(this.options.hubModel || '').split('/')[0];
      if (line && model.slice(0, at) !== line) throw new Error('这个模型在另一条线路上：Qwen Code 会话里只能换同一线路的模型，要用它请新建会话');
      wireModel = model.slice(at + 1);
      if (!wireModel) throw new Error('请选择有效模型');
    }
    if(configId) {
      const option=this.configOptions.find(o=>o.id===configId && ['mode','thought_level'].includes(o.category));
      const choice=option?.options?.flatMap(o=>o.options || [o]).find(o=>o.value===configValue);
      if(!choice)throw new Error('原生配置选项已失效');
      const result=await this.client.request('session/set_config_option',{sessionId:this.threadId,configId,value:configValue});
      if(result.configOptions?.find(o=>o.id===configId)?.currentValue!==configValue)throw new Error('原生 Harness 未确认设置');
      this.configOptions=result.configOptions;
    }
    for (const [category, value, shown] of [['model', wireModel, model], ['thought_level', effort, effort]]) {
      if (!value) continue;
      const option = this.configOptions.find(o => o.category === category || o.id === (category === 'thought_level' ? 'reasoning_effort' : category));
      if (option) {
        const flat = (option.options || []).flatMap(o => o.options || [o]);
        const choice = flat.find(o => o.value === value || (category === 'model' && (
          (this.options.kind === 'qwen' && o.name === value)
          // ZCode 的模型选项值是「<线路>\<模型>」：老路是 hub-token-plan，公司版是 hub-company（core/zcode-acp-profile.js PROVIDER_ID）。
          || (this.options.kind === 'glm' && (o.value === 'hub-token-plan\\' + value || o.value === 'hub-company\\' + value))
          || (this.options.kind === 'deepseek-acp' && dshModelOf(o.value) === value && dshRouteOf(o.value) === dshRouteOf(option.currentValue)))))
          || (category === 'model' && this.options.kind === 'deepseek-acp' && !dshRouteOf(option.currentValue) ? flat.find(o => dshModelOf(o.value) === value) : null);
        if (!choice) throw new Error('Harness 未提供配置值：' + value);
        const response = await this.client.request('session/set_config_option', { sessionId: this.threadId, configId: option.id, value: choice.value });
        const confirmed = response.configOptions?.find(o => o.id === option.id);
        if (confirmed?.currentValue !== choice.value) throw new Error('Harness 未确认配置变更：' + value);
        this.configOptions = response.configOptions;
      } else if (category === 'model' && this.models?.currentModelId === value) {
        // Older ACP model capability already reports the requested model.
      } else if (category === 'model' && this.models?.availableModels?.some(m => m.modelId === value)) {
        await this.client.request('session/set_model', { sessionId: this.threadId, modelId: value });
        // 旧式协议：记下实际模型，A→B→A 时第二次不会被当成「已经是 A」跳过（2026-12-17 审查 P1-2）。
        if (this.models) this.models.currentModelId = value;
      } else throw new Error('Harness 未声明可确认的配置：' + category);
      if (category === 'model') {
        // 内部（图片能力、fork、历史）一律用 qwen 认的裸名；对外报的带线路前缀见 shownModel()。
        this.currentModel = value;
        // Qwen：重连 / 换权限档重启后 _start 按 options.model 重新配置模型；切成功就同步，免得退回启动时的模型（审查 P1-1）。
        if (this.options.kind === 'qwen') {
          const line = (/^(hub-[a-z]+)\//.exec(String(this.options.hubModel || '')) || [])[1];
          this.options.model = value;
          this.options.hubModel = shown !== value ? shown : line ? line + '/' + value : this.options.hubModel;
        }
      }
      if (category === 'thought_level') this.currentEffort = value;
    }
    this.currentEffort=this.configOptions.find(o=>o.category==='thought_level')?.currentValue || null;
    if(!this.bootstrapping)this.emit('bound', { threadId: this.threadId, model: this.shownModel(), configOptions: this.configOptions });
    this.apply({type:'configuration',error:null});
    this.persist();
    return { ok: true, modelId:this.shownModel(),displayName:this.currentModel,effort:this.currentEffort || null,appliesOn:'next-turn' };
    } catch(error) {
      if(error.uncertain)this.apply({type:'configuration',error:CHECK_SETTINGS});
      throw error;
    } finally {this.configuring=false;}
  }
  async idle(timeoutMs = 0, signal) {
    await this.start();
    if (this.runtime.connection !== 'connected') throw new Error('ACP 连接异常');
    if (!this.active && this.runtime.submission?.status !== 'unknown') return;
    return new Promise((resolve, reject) => {
      let timer;
      const clean = () => { clearTimeout(timer); this.off('state', changed); signal?.removeEventListener('abort', abort); };
      const abort = () => { clean(); reject(signal.reason); };
      const changed = r => {
        if (r.connection !== 'connected') { clean(); reject(new Error('ACP 连接异常')); }
        else if (TERMINAL.has(r.state)) { clean(); resolve(); }
      };
      this.on('state', changed);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      if (timeoutMs) timer = setTimeout(() => { clean(); reject(new Error('ACP 尚未确认结束')); }, timeoutMs);
    });
  }
  // 内存里只留最近若干轮（core/native-history-cap.js）；完整历史仍在历史库里，分叉时从库里取全量。
  // trimmedTurns 记丢了几轮，按轮次序号定位（GLM 分叉）时补回去。
  trimHistory() {
    const cap = require('./native-history-cap');
    const n = cap.trimTurnMap(this.history, { skip: this.active?.turnId || this.runtime.turnId });
    if (n) this.trimmedTurns = (this.trimmedTurns || 0) + n;
    for (const id of [...this.completed.keys()]) if (this.completed.size > cap.KEEP && !this.history.has(id)) this.completed.delete(id);
    return n;
  }
  fullHistory() {
    if (!this.trimmedTurns) return [...this.history.values()];
    try {
      const saved = this.historyStore()?.read(() => {});
      if (saved?.turns?.length) {
        const live = new Map(this.history);
        const ordered = saved.turns.map(turn => live.get(turn.id) || turn);
        const savedIds = new Set(saved.turns.map(turn => turn.id));
        for (const turn of live.values()) if (!savedIds.has(turn.id)) ordered.push(turn);
        return ordered;
      }
    } catch { /* 历史库读不了：退回内存里的近期轮次 */ }
    return [...this.history.values()];
  }
  async reconcile() { if (this.runtime.connection !== 'connected') throw new Error('ACP 需恢复连接'); return this.runtime; }
  async fork() {
    await this.start();
    if(this.active || this.runtime.connection!=='connected' || this.runtime.submission?.status==='unknown')throw new Error('请先确认当前轮次结束再分叉');
    let result;
    if(this.options.kind==='qwen') result=await this.client.request('qwen/control/session/branch',{sessionId:this.threadId});
    else if(this.capabilities.sessionCapabilities?.fork) result=await this.client.request('session/fork',{sessionId:this.threadId,cwd:this.options.cwd,modelId:this.currentModel,
      ...(this.options.kind==='glm'?{target:{kind:'turn',turnIndex:Math.max(0,this.history.size+(this.trimmedTurns||0)-1)}}:{})});
    else throw new Error('当前原生 Harness 不支持分叉');
    const sessionId=result.sessionId || result.newSessionId || result.forkedSessionId;
    if(!sessionId || sessionId===this.threadId)throw new Error('原生分叉未返回独立会话');
    this.persist();
    return {sessionId,home:this.options.home,history:this.fullHistory()};
  }
  async reconnect({ preservePending = false } = {}) {
    if (this.active && this.runtime.connection === 'connected') throw new Error('当前 ACP 仍在执行，不重复启动');
    if (!preservePending) this.promptQueue.hold('连接已恢复，请确认后发送');
    // 零轮收紧（setPermissionMode 标的 freshRestart）：原会话还没落盘，记录里也不留它的编号，重启后新开（存盘前清，start 会按存盘接回）。
    const fresh = this.freshRestart === true;
    if (fresh) { this.freshRestart = false; this.freshStart = true; this.threadId = null; this.options.resumeId = undefined; }
    this.persist();
    this.client?.close();
    this.runtime = { ...createNativeRuntime(this.runtime.epoch + 1), submission: this.runtime.submission, connectingSince: Date.now() };
    this.emit('state', this.runtime);
    this.active = null;
    this.startCancelRequested = false;
    this.startCancelledClient = null;
    this.startCancelledReady = null;
    // 启动中取消或超时后重新启动：这时还没接上会话（threadId 为空），沿用原来要接回的会话 id，
    // 不能用空值覆盖——否则会静默新建一个空会话，丢掉原会话（审查 P1-2）。
    if (!fresh && this.threadId) this.options.resumeId = this.threadId;
    this.ready = null;
    this.preservePending = preservePending;
    try { return await this.start(); }
    finally { this.preservePending = false; }
  }
  reviewUnknownSubmission(id, epoch) {
    // 核对的是之前那条结果不明、后面已有新消息发出的旧消息：只收起它的标记，不碰当前这一轮。
    const current = this.runtime.submission;
    const prior = priorUnknownList(current);
    if (id && prior.some(item => item.id === id)) {
      if (this.runtime.connection !== 'connected' || this.runtime.epoch !== epoch) throw new Error('请先重新连接并核对会话记录');
      // 按 ID 只移除被核对的那一条，其余没核对的继续留着。
      const rest = prior.filter(item => item.id !== id);
      this.apply({ type: 'submission', submission: { ...withoutPrior(current), ...(rest.length ? { priorUnknown: rest } : {}) } });
      this.persist();
      return { ok: true, resent: false };
    }
    if (this.active || this.runtime.connection !== 'connected' || this.runtime.epoch !== epoch
        || this.runtime.submission?.id !== id || this.runtime.submission?.status !== 'unknown') throw new Error('请先重新连接并核对会话记录');
    this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'reviewed' } });
    this.persist();
    return { ok: true, resent: false };
  }
  write(data) {
    if (data === '\x03') this.interrupt().catch(error => this.emit('action-error',error.message));
    else this.emit('action-error','ACP 不接收终端按键，请使用 Hub 提交入口');
  }
  kill() {
    if (this.closed) return;
    // 保存失败要报出来，但不拦关闭：关闭方（会话管理、DSH 的异步释放）只需要会话确实关掉。
    try { this.promptQueue.hold('会话已关闭，消息未发送');this.persist(); }
    catch (error) {
      console.warn('[acp] 关闭会话时历史保存失败：', error.message);
      this.emit('action-error', 'ACP 历史保存失败：' + error.message);
    }
    finally {
      this.closed = true;
      if (this.active) { clearTimeout(this.active.timer); clearTimeout(this.active.cancelTimer); this.active.reject(new Error('ACP 会话已关闭')); }
      this.client?.close();
      clearImmediate(this.promptQueue.scheduled);
      if (!this._backstageDetached) this.backstage.close();
      this._historyStore?.close();
      this._historyStore = null;
      this.emit('exit', { exitCode: 0 });
    }
  }
}
// 休眠会话（进程没起）读 Hub 自己存的 ACP 历史（Hermes 用；审查 P1-1）。配置域对不上或没存过时返回 null。
// throwOnError（引用会话用）：只有「记录不存在」返回 null，锁库、损坏、配置域对不上都抛出，调用方给人话原因；
// 默认（卡片视图）照旧读不到就返回 null。
function withStoredAcpSession({ id, kind, cwd, profileId, storeDir, throwOnError = false }, read, archive = {}) {
  if (!id || !storeDir || !cwd) return null;
  const file = path.join(storeDir, createHash('sha256').update(id).digest('hex') + '.json');
  if (!fs.existsSync(file + '.sqlite') && !fs.existsSync(file)) return null;
  const reader = new AcpSession({ id, kind, cwd, profileId, storeDir });
  try {
    try { reader.loadHistory({ archive }); } catch (error) { if (throwOnError) throw error; return null; }
    if (!reader.saved) return null;
    reader.threadId = reader.saved.sessionId || null;
    return read(reader);
  } finally { try { reader._historyStore?.close(); } catch (_) {} try { reader.backstage?.close?.(); } catch (_) {} }
}

function readStoredAcpTranscript(config, options = {}) {
  const { turnId, latestTurn, limit, fromTail } = options;
  return withStoredAcpSession(config, reader => reader.readTranscript(options), { turnId, latestTurn, limit, fromTail });
}

function readStoredAcpSubmission(config, clientSubmissionId, readUnfinished) {
  return withStoredAcpSession(config, reader => {
    if (config.sessionId && reader.threadId !== config.sessionId) return null;
    const turn = reader.saved.turns.findLast(item => item.items?.some(user =>
      user.type === 'userMessage' && !user.externalPrompt && user.clientId === clientSubmissionId));
    if (!turn) {
      const queued = reader.saved.pendingPrompts || [];
      const held = config.withdrawHeld && queued.some(record => record.id === clientSubmissionId);
      if (held) reader.historyStore().sync({ ...reader.saved, pendingPrompts: queued.filter(record => record.id !== clientSubmissionId) });
      return { held };
    }
    const archived = reader.readOutcome(turn.id);
    const recovered = !TERMINAL.has(turn.status) || ['hub_restart_interrupted', 'serve_restart_interrupted',
      'serve_restart_not_delivered'].includes(turn.recoveryReason)
      ? readUnfinished?.({ sessionId: reader.threadId, turn }) : null;
    return Promise.all([archived, recovered]).then(([previous, outcome]) => ({ turnId: turn.id, outcome: outcome
      ? { ...outcome, turnId: turn.id, clientSubmissionId, signalSource: BACKEND } : previous }));
  }, { submissionId:clientSubmissionId });
}

module.exports = { dshModelOf, dshRouteOf, acpReplayTurns, AcpSession, BACKEND, acpTurnUsage, answerFromItems, readStoredAcpTranscript, readStoredAcpSubmission, unknownSubmissionIds, ownsSubmission, archiveUnknown };
