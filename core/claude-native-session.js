'use strict';
const { EventEmitter } = require('events');
const { randomUUID, createHash } = require('crypto');
const { ClaudeStreamClient, protocolError } = require('../main/claude-stream-client');
const { resolveHandshakeBudget } = require('./claude-handshake-timeout.js');
const { CONTINUATION_ORIGINS, claudeTranscriptTurns, tailClaudeRecords, hubSystemFrame } = require('./claude-native-transcript');
const { findNativeClaudeHistory, processExists, renameNativeClaudeHistory } = require('./claude-native-history');
const ownership = require('./native-session-ownership');
const { ClaudeNativeActivities } = require('./claude-native-activities');
const { NATIVE_CONFIRMATION_MS } = require('./native-confirmation-policy');
const { probeSubmissionReceipt } = require('./claude-receipt-probe');
const { noteSessionStart } = require('./claude-model-discovery');
const { wakingTasks } = require('./session-activity');

const BACKEND = 'claude-stream-json';
const TERMINAL = new Set(['completed', 'failed', 'interrupted']);
const CLAUDE_MODEL_ALIASES = new Set(['default', 'best', 'opus', 'sonnet', 'haiku', 'opusplan', 'opus[1m]', 'sonnet[1m]']);
const DELEGATED = new Set(['local_agent', 'local_workflow']);
// 点停止后，拒绝待批请求、停后台任务、撤回插话这些附带动作总共最多等 3 秒。
const STOP_BUDGET_MS = 3000;
// 每条提交的发送先后（停止放回输入框时按它排序；createdAt 同一毫秒会并列）。
let submitSeq = 0;
const TASK_TERMINAL = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Measured against Claude Code 2.1.269: `/effort banana` answers "Valid options
// are: low, medium, high, xhigh, max, ultracode, auto". The --effort launch flag
// accepts only the first five, so only those are written back to the args.
const EFFORT_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'auto']);
const EFFORT_LAUNCH_LEVELS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function contentBlocks(text, attachments = []) {
  if (typeof text !== 'string') throw new TypeError('Claude prompt must be one string');
  const content = [{ type: 'text', text }];
  for (const item of attachments) {
    if (item.type !== 'image' || !item.source || !['base64', 'url'].includes(item.source.type)) {
      throw new Error('Unsupported Claude attachment; expected an SDK image source');
    }
    content.push({ type: 'image', source: { ...item.source } });
  }
  return content;
}
function canonicalContent(content) {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
const sameRule = (a, b) => JSON.stringify(stable({ ...a, destination: null })) === JSON.stringify(stable({ ...b, destination: null }));
function allowedPermissionUpdates(request, updates) {
  if (!Array.isArray(updates)) throw protocolError('权限规则格式无效', 'CLAUDE_PERMISSION_INVALID');
  const suggestions = Array.isArray(request.params?.suggestions) ? request.params.suggestions : [];
  const planEdits = request.params?.toolName === 'ExitPlanMode' ? [{ type: 'setMode', mode: 'acceptEdits' }] : [];
  return updates.map(update => {
    if (!update || typeof update !== 'object' || ![...suggestions, ...planEdits].some(allowed => sameRule(allowed, update))) {
      throw protocolError('这条权限规则不是 Claude 为本次请求建议的，未采用', 'CLAUDE_PERMISSION_INVALID');
    }
    return { ...update, destination: 'session' };
  });
}
function digest(content) { return createHash('sha256').update(JSON.stringify(stable(canonicalContent(content)))).digest('hex'); }
function textOf(content) {
  if (typeof content === 'string') return content;
  return (content || []).filter(block => block.type === 'text').map(block => block.text).join('');
}
// The backstage pane is a terminal: model text arrives as plain newlines and an
// escape sequence from a tool result must never be able to drive the emulator.
// Same contract the Codex native session uses for its own backstage output.
function sanitizeTerminal(text) {
  return String(text || '').replace(/\x1b/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function initialRuntime(sessionId, previous) {
  return { state: 'unknown', connection: 'connecting', epoch: (previous?.epoch || 0) + 1, revision: 0,
    providerSessionId: sessionId, turnId: null, userMessageId: null, ownerPid: process.pid, childPid: null,
    startedAt: 0, completedAt: 0, requests: [], waitingFlags: [], submission: null, queued: [],
    reason: previous && !TERMINAL.has(previous.state) && previous.state !== 'idle'
      ? '上次 Claude 提交状态需要核对' : '正在连接 Claude' };
}

class ClaudeNativeSession extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.sessionId = options.resumeSessionId && !options.fork ? options.resumeSessionId : options.sessionId || randomUUID();
    if (!UUID.test(this.sessionId) || (options.resumeSessionId && !UUID.test(options.resumeSessionId))) {
      throw new Error('Claude resume/new session requires an exact UUID');
    }
    this.runtime = initialRuntime(this.sessionId, options.restoredRuntime);
    this.unreconciled = !!options.restoredRuntime && !TERMINAL.has(options.restoredRuntime.state)
      && options.restoredRuntime.state !== 'idle';
    this.records = new Map();
    for (const saved of options.restoredRecords || []) {
      // /clear 换绑 id 后，旧 id 下已结束的提交仍留在本会话的提交日志里；它们属于旧对话，跳过即可。
      // 没结束的旧提交仍按原规则拒绝，避免把另一段对话的悬空提交认到新对话上。
      if (saved.providerSessionId !== this.sessionId && TERMINAL.has(saved.status || saved.sendStatus)) continue;
      if (saved.providerSessionId !== this.sessionId) throw new Error('Stored submission belongs to a different Claude session');
      if (digest(saved.content) !== saved.promptFingerprint) throw new Error('Stored Claude submission content is corrupted');
      const savedStatus = saved.status || saved.sendStatus;
      const terminal = TERMINAL.has(savedStatus);
      const status = terminal ? savedStatus : 'unknown';
      this.records.set(saved.submissionId, { ...saved, fingerprint: saved.promptFingerprint, status,
        accepted: saved.accepted === true || (saved.accepted == null && terminal), started: terminal, durable: true,
        messages: new Map((saved.transcriptMessages || []).map(frame => [frame.uuid || frame.message?.id, frame])),
        resolve() {}, reject() {}, ack: Promise.resolve(null) });
      if (!terminal && !saved.reconciliation) this.unreconciled = true;
    }
    if (this.records.size && [...this.records.values()].every(record => TERMINAL.has(record.status) || record.reconciliation)) {
      this.unreconciled = false;
    }
    // A dev-group seat holds its identity without spawning an engine until it is
    // actually given work. Claude owns its session UUID from the start, so an
    // unstarted seat is simply one whose engine has never run -- there is no
    // thread to reconcile and nothing to recover.
    this.lazyStart = options.lazyStart === true || options.restoredRuntime?.lazyStart === true;
    if (this.lazyStart && !this.records.size && !options.resumeSessionId && !this.unreconciled) {
      Object.assign(this.runtime, { state: 'idle', connection: 'unstarted', lazyStart: true,
        reason: '尚未开始，收到消息后启动' });
    }
    this.queue = [];
    this.active = null;
    // 已写进引擎、还没被读到的插话（见 steer()）。
    this.steering = [];
    this.seen = new Set();
    this.tasks = new Map();
    this.endedTasks = new Map();   // 收到过结束通知的后台任务；断线清空 tasks 不会记进来（#3144）
    this.activities = new ClaudeNativeActivities(options);
    this.activities.recoverTasks(options.restoredRuntime?.backgroundTasks || [], this.runtime.epoch - 1, false);
    this.activities.settleUnknown('hub', { persist: false });
    for (const record of this.records.values()) this.activities.rememberTools(record);
    if (this.activities.pending().length) this.unreconciled = true;
    this.completedResultIds = new Set([...this.records.values(), ...this.activities.records.values()]
      .map(record => record.providerResultId || record.resultId).filter(Boolean));
    this.foregroundState = 'idle';
    this.closed = false;
    this.closePromise = null;
    this.ready = null;
    this.client = null;
    this.configurationChange = null;
    this.reconnecting = false;
    this.reconnectPending = false;
    this.recoveryReady = false;
    this.backstage = new (require('./claude-backstage').ClaudeBackstage)(this);
    this.on('item', event => this.backstage.frame(event.message, event.userMessageId));
    this.on('lifecycle', event => {
      if (event.type === 'agent-turn-complete') this.backstage.frame(event.result, event.userMessageId);
      if (event.type === 'submission-accepted') {
        const record = this.records.get(event.clientSubmissionId);
        if (record) this.backstage.frame({type:'user', uuid:record.userMessageId, message:{content:record.content}}, record.userMessageId);
      }
    });
    this.on('action-error', message => this.backstage.note('操作失败', message, 'error'));
    if (this.unreconciled) this.runtime.reason = '上次 Claude 提交状态需要核对；不会自动重发';
  }

  get pid() { return this.client?.proc?.pid || null; }
  readBackstage(options) { return this.backstage.read(options); }
  async prepareBackstageExport() {
    let page;
    do { page = this.backstage.read({history:true, limit:1}); await new Promise(resolve => setImmediate(resolve)); } while (page.historyMore);
  }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  print(text) { this.emit('data', sanitizeTerminal(text).replace(/\r?\n/g, '\r\n')); }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize() {}
  kill() {
    this.close().catch(error => this.emit('action-error', error.message));
  }
  write() { throw new Error('Claude native sessions accept structured prompts, not terminal input'); }
  transcript(options = {}) {
    const records = [...this.records.values(), ...this.activities.records.values()].sort((a, b) => a.createdAt - b.createdAt);
    return claudeTranscriptTurns(options.tailRecords ? tailClaudeRecords(records, options.tailRecords) : records);
  }

  historyExclusions() {
    const excludeEntryIds = []; const excludeMessageIds = [];
    // 消息号只在认得出属于这条记录的那一轮里用来去重，跨轮同号不排。
    const excludeGroups = [];
    for (const record of [...this.records.values(), ...this.activities.records.values()]) {
      excludeEntryIds.push(record.userMessageId);
      const group = { entryIds: record.userMessageId ? [record.userMessageId] : [], messageIds: [] };
      for (const frame of [...(record.messages?.values() || []), ...(record.streams?.values() || [])]) {
        if (frame.uuid) { excludeEntryIds.push(frame.uuid); group.entryIds.push(frame.uuid); }
        if (frame.message?.id) { excludeMessageIds.push(frame.message.id); group.messageIds.push(frame.message.id); }
      }
      excludeGroups.push(group);
    }
    return { excludeEntryIds, excludeMessageIds, excludeGroups };
  }

  // The echo proves the engine received exactly this submission. A slash command
  // is the one case where it legitimately differs: the engine answers with its
  // own <command-name> envelope, so verify the command identity instead of the
  // bytes rather than weakening the check for ordinary prompts.
  echoMatches(message, record) {
    if (digest(message.message.content) === record.fingerprint) return true;
    if (!record.commandName) return false;
    const echoed = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(textOf(message.message.content));
    if (!echoed) return false;
    const normalize = value => String(value).trim().replace(/^\//, '').toLowerCase();
    // 别名命令：引擎回显的是正式名（2026-11-30 真机：/cost 回显 /usage）。不认别名会判「回显正文不同」断开连接，
    // 后面排队的命令全卡在待核对。只认已知别名，别的命令名不同仍按不符处理。
    const ALIASES = { cost: 'usage' };
    const sent = normalize(record.commandName);
    return normalize(echoed[1]) === (ALIASES[sent] || sent) || normalize(echoed[1]) === sent;
  }

  update(patch) {
    // 这里清的是一次**还在期限内**的停止，所以判据必须是正面证据：所有活儿都
    // 拿到了终局回执。判成 unknown 不是证据 —— 用它清停止等于替 Claude 说「停好了」。
    // 超时之后那条另有出路（clearUnresolvedStop），不靠这里放宽。
    if (this.cancellation?.hadWork && !this.active && !this.activities.pending().length && !this.tasks.size) {
      clearTimeout(this.cancellation.timer); this.cancellation = null;
      patch = { ...patch, cancellation:null };
    }
    const backgroundTasks = [...this.tasks.values()];
    // 唤醒时刻已过且已有回合在跑：这个定时已经兑现，清掉；时刻未到的不动（用户在唤醒前插话不取消定时）。
    const wake = patch.scheduledWakeup !== undefined ? patch.scheduledWakeup : this.runtime.scheduledWakeup;
    if (wake && Number(wake.at) <= Date.now() && (this.active?.started || this.activities?.live().length)) {
      patch = { ...patch, scheduledWakeup: null };
    }
    const backgroundActivities = this.activities?.pending().map(r => ({ id: r.userMessageId, origin: r.origin, state: r.status })) || [];
    if (['completed', 'failed', 'interrupted', 'idle'].includes(patch.state)) this.foregroundState = patch.state;
    if (!this.active && !this.unreconciled && this.runtime.connection === 'connected'
        && patch.connection !== 'disconnected') {
      const busy = backgroundTasks.some(task => DELEGATED.has(task.type)) || this.activities.live().length;
      const requests = patch.requests || this.runtime.requests;
      // 一次没得到确认的停止推翻的正是「它还在跑」这个判断本身，所以它压过
      // busy。继续报「工作中」会把核对按钮挡掉，用户就没有任何出口了 —— 这正是
      // 2026-09-23 那个会话被锁死两个多小时的那一步。
      const unresolvedStop = !!this.cancellation?.unresolved;
      // 没有活儿在跑、却还留着一条没有结局的后台活动：同样是待核对，不是工作中。
      const staleActivity = !busy && !requests.length
        && backgroundActivities.some(activity => activity.state === 'unknown');
      patch = unresolvedStop
        ? { ...patch, state: 'unknown',
          reason: patch.reason || this.runtime.reason || 'Claude 停止结果待核对；不会自动重发' }
        : staleActivity
          ? { ...patch, state: 'unknown', reason: patch.reason || 'Claude 后台活动没有结果，需要核对；不会自动重发' }
          : { ...patch, state: requests.length ? 'waiting' : busy ? 'running' : this.foregroundState,
            ...(busy && !requests.length ? { reason: 'Claude 后台活动仍在进行；用户回合已单独结算' } : {}) };
    }
    // 前台空闲（这一轮已答完、没有待批）而后台还有会把会话叫醒的工作：供侧栏显示「等后台」，不改上面的 state。
    const connected = (patch.connection || this.runtime.connection) === 'connected';
    const waking = connected && !this.active && !(patch.requests || this.runtime.requests || []).length
      ? wakingTasks(backgroundTasks) : [];
    if (!waking.length) this.backgroundSince = 0;
    else if (!this.backgroundSince) this.backgroundSince = Date.now();
    const background = waking.length ? {
      since: this.backgroundSince,
      tasks: waking.slice(0, 8).map(task => ({ id: task.id, type: task.type || '', description: task.description || '', startedAt: task.startedAt || 0 })),
    } : null;
    this.runtime = { ...this.runtime, ...patch, recoveryReady: this.recoveryReady,
      backgroundTasks, backgroundActivities, background,
      revision: this.runtime.revision + 1, observedAt: Date.now(),
      queued: this.queue.map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId })),
      steering: (this.steering || []).map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId, steerOf: record.steerOf })) };
    this.emit('state', this.runtime);
  }

  receipt(record) {
    return { ok: !['rejected', 'unknown', 'content-mismatch'].includes(record.status),
      sendStatus: record.status, source: BACKEND, submissionId: record.submissionId,
      clientSubmissionId: record.submissionId, providerSessionId: this.sessionId,
      userMessageId: record.userMessageId, providerTurnId: null, promptFingerprint: record.fingerprint,
      ...(record.submittedAt ? {submittedAt:record.submittedAt} : {}) };
  }

  lifecycle(type, record, extra = {}, beforeEmit = null) {
    const event = { type, hubSessionId: this.options.id, kind: this.options.kind || 'claude',
      signalSource: BACKEND, providerSessionId: this.sessionId, ccSessionId: this.sessionId,
      // Hub's turn key is explicitly the input UUID, not an invented provider turn ID.
      turnId: record?.userMessageId || null, providerTurnId: null,
      userMessageId: record?.userMessageId || null, clientSubmissionId: record?.submissionId || null,
      promptFingerprint: record?.fingerprint || null, ...extra };
    if (this.options.persistLifecycle) {
      const saved = this.options.persistLifecycle(event);
      if (saved && typeof saved.then === 'function') throw new Error('persistLifecycle must durably save synchronously before emitting');
    }
    if (beforeEmit) beforeEmit();
    this.emit('lifecycle', event);
  }

  start() {
    if (!this.ready) this.ready = this._start();
    return this.ready;
  }

  async _start() {
    if (this.runtime.connection === 'unstarted') {
      this.update({ connection: 'connecting', state: 'unknown', reason: '正在连接 Claude' });
    }
    const previous = this.options.restoredRuntime;
    // 下面两次同步身份核对只读缓存：先在这里异步查好（主线程不同步等 powershell，2026-12-04）。
    if (previous && previous.ownerPid !== process.pid) await require('./owned-process').prefetch([previous.ownerPid, previous.childPid]);
    const oldHubAlive = previous && previous.ownerPid !== process.pid && require('./owned-process').matches(previous.ownerPid, previous.observedAt);
    const oldChildAlive = previous && previous.ownerPid !== process.pid && require('./owned-process').matches(previous.childPid, previous.observedAt);
    if (oldChildAlive || (!this.options.ownership && oldHubAlive)) {
      throw protocolError('旧 Claude 写入进程仍存活，请先在原 Hub 结束该会话再恢复', 'CLAUDE_WRITER_ACTIVE');
    }
    const launchArgs = [...(this.options.launchArgs || [])];
    if (this.options.ownership === true) {
      let proof;
      try { proof = await ownership.assertNoOtherHubOwner(this.options, this.sessionId); }
      catch (error) { if (error.nativeDraft) this.emit('migration-draft', error.nativeDraft); throw error; }
      if (oldHubAlive && !proof?.checkedPids.includes(previous.ownerPid)) {
        throw protocolError('无法核对旧 Hub 是否已释放此 Claude 会话', 'CLAUDE_WRITER_ACTIVE');
      }
      if (this.closed) throw protocolError('Claude startup was cancelled before ownership', 'CLAUDE_CLOSED');
      this.lease = ownership.claimThread(this.options, this.sessionId, null);
    }
    // 终端接管回到卡片时按同一个 id 恢复；那段对话若一轮都没聊过（磁盘上还没有记录），
    // --resume 会报 No conversation found，改用 --session-id 原样沿用这个 id。
    if (this.options.resumeSessionId && !this.options.fork && this.options.sameIdFallback === true
        && !findNativeClaudeHistory(this.options.resumeSessionId, this.options)) {
      launchArgs.push('--session-id', this.options.resumeSessionId);
    } else if (this.options.resumeSessionId) {
      launchArgs.push('--resume', this.options.resumeSessionId);
      if (this.options.fork) launchArgs.push('--fork-session', '--session-id', this.sessionId);
    } else launchArgs.push('--session-id', this.sessionId);
    // 这次进程能不能当场切到完全放行（引擎只认启动参数，见 core/session-permission-switch.js launchAllowsBypass）。
    this.launchBypass = require('./session-permission-switch').launchAllowsBypass(launchArgs);
    // 保留 resume / fork 的容错预算；历史体积不能证明初始化的实际耗时或阶段。
    const handshake = resolveHandshakeBudget({
      resumeSessionId: this.options.resumeSessionId,
      homeDir: this.options.homeDir,
    });
    if (handshake.reason) {
      this.update({ connection: 'connecting', state: 'unknown', reason: handshake.reason });
      // 放宽过的预算要留痕：出问题时第一个要回答的问题就是「当时到底等了多久」。
      this.backstage.note('连接 Claude', `${handshake.reason}；握手超时上限 ${Math.round(handshake.timeoutMs / 1000)} 秒（非预计耗时）`);
      console.log(`[claude-native] handshake budget ${Math.round(handshake.timeoutMs / 1000)}s for ${handshake.bytes} bytes of history (${this.sessionId})`);
    }
    if(this.options.unifiedMcpContext){
      this.claudeTools?.dispose();
      this.claudeTools=null;
      try{
        this.claudeTools=await require('./claude-session-tools').attachClaudeTools(this,launchArgs);
      }catch{
        this.emit('action-error','外接工具连接失败。对话仍可使用，请重连后再试。');
      }
      if(this.closed){
        this.claudeTools?.dispose();
        if(this.lease){ownership.releaseThread(this.lease);this.lease=null;}
        throw protocolError('Claude session closed during startup','CLAUDE_CLOSED');
      }
    }
    const clientOptions = {
      ...this.options,
      launchArgs,
      initializeTimeoutMs: Number(this.options.initializeTimeoutMs) > 0
        ? Number(this.options.initializeTimeoutMs)
        : handshake.timeoutMs,
    };
    try {
      this.client = this.options.clientFactory
        ? this.options.clientFactory(clientOptions)
        : new ClaudeStreamClient(clientOptions);
    } catch (error) {
      this.claudeTools?.dispose();
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      throw error;
    }
    const client = this.client;
    const toolConnection=this.claudeTools;
    const current = () => this.client === client && !this.reconnecting;
    client.on('disconnect', error => { if (current()) this.disconnect(error); });
    client.on('diagnostic', event => {
      if (!current()) return;
      if (event.type === 'stderr') this.backstage.note('Claude stderr', event.message, 'warning');
      this.emit('diagnostic', event);
    });
    // Unexpected child exits keep the logical session recoverable. Explicit
    // closure publishes its own single exit after the child and lease drain.
    client.on('exit', event => { if (current() && !this.closed) this.emit('exit', event); });
    client.on('message', message => {
      if (!current()) return;
      try { this.message(message); }
      catch (error) { this.disconnect(protocolError('Claude message handler: ' + error.message)); }
    });
    client.on('request', request => { if (current()) this.request(request); });
    client.on('request-cancelled', id => {
      if (!current()) return;
      const requests = this.runtime.requests.filter(r => r.id !== id);
      this.update({ requests, state: this.unreconciled ? 'unknown' : requests.length ? 'waiting'
        : this.active?.accepted ? 'running' : this.runtime.state });
    });
    const handshakeStarted = performance.now();
    try {
      const starting = this.client.start();
      // Bind the exact spawned child before awaiting the protocol handshake.
      starting.catch(() => undefined);
      if (this.lease && this.pid) ownership.bindServerPid(this.lease, this.pid);
      const boundEarly = !!this.pid;
      await starting;
      // 结构化启动先做能力探测再 spawn，上面同步取 pid 时子进程还没起：握手完成后补绑一次。
      if (!boundEarly && this.lease && this.pid && this.client === client) ownership.bindServerPid(this.lease, this.pid);
      if (this.options.resumeSessionId) {
        const elapsedMs = Math.round(performance.now() - handshakeStarted);
        this.backstage.note('Claude 连接完成', `initialize 已确认，耗时 ${elapsedMs} ms；历史 ${handshake.bytes} bytes`);
        console.log(`[claude-native] initialize completed in ${elapsedMs}ms (${this.sessionId})`);
      }
    } catch (error) {
      toolConnection?.dispose();
      await client.close();
      // 已被 keepLaunchPermissionMode(abort) 摘掉的握手：租约已释放，新连接的租约不归它管。
      if (this.client === client && this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      if (this.client !== client) throw protocolError('Claude startup superseded', 'CLAUDE_SUPERSEDED');
      throw error;
    }
    // 握手期间被回滚摘掉（档位不对）：这个进程不许再发布「已连接」，直接结束丢弃。
    if (this.client !== client) {
      toolConnection?.dispose();
      await client.close().catch(() => undefined);
      throw protocolError('Claude startup superseded', 'CLAUDE_SUPERSEDED');
    }
    if (this.closed) throw protocolError('Claude session closed during startup', 'CLAUDE_CLOSED');
    for (const activity of this.activities.pending()) this.activities.save(activity);
    this.activities.saveUnsavedSettlements();
    // The engine reports whether Fast is actually serving this session and why
    // not. That is the only honest source for the speed chip: the launch
    // overlay is a request, and a subscription or model can refuse it.
    const initialization = this.client.initialization || {};
    this.update({ connection: 'connected', childPid: this.pid, bypassAvailable: this.launchBypass === true,
      fastMode: initialization.fast_mode_state === 'on',
      fastModeBlocked: initialization.fast_mode_disabled_reason || null,
      permissionMode: initialization.current_permission_mode || this.runtime.permissionMode || null,
      state: this.unreconciled ? 'unknown' : this.runtime.requests.length ? 'waiting' : 'idle',
      reason: this.unreconciled ? '上次 Claude 提交状态需要核对；不会自动重发' : null });
    this.print('\nClaude 已连接。请使用 Hub 输入框发送消息；本页显示引擎原始输出。\n');
    // 连上之后立刻把上一轮的悬空提交核对掉。Codex 有 thread/read 可以直接问
    // App Server「上一轮到底结束了没」，stream-json 没有对应的协议调用，所以
    // 这里读原生 transcript —— 这是 Hub 手上唯一的证据来源。
    // 不这么做的后果实测过：2026-09-20 17:04 那一轮被打断后，会话每次打开都
    // 连上（2388 ms），却永远停在 unknown，只有用户亲手发一条消息才会解开。
    // 群聊和无人值守席位不在这条路上：那里「停下来等人看一眼」是有意的关卡。
    // 普通会话用的是和「核对上次任务」按钮完全相同的语义（2026-09-24 用户决定：
    // 不要再弹这个提示）。此刻 start() 已确认旧 writer 退出、新进程刚起，旧提交
    // 不可能还在跑；按钮能做的也只是登记「不重发、不追认成功」，让人去点毫无增益。
    // 无人值守会话（autonomous，非群聊）没人会来点核对：会话记录尾部没有悬空的工具（上一步不是做到一半）时，
    // 同样自动核对放行（只登记「不重发、不追认成功」）；有悬空工具才停下等人确认。
    let autonomousClear = false;
    // 只对结构化会话启用；其余无人值守会话（如联赛席位）保持原样：停下等人确认。
    if (this.options.structured === true && this.unreconciled && !this.options.meetingId && this.options.autonomous === true) {
      try {
        const tail = require('./claude-native-tail').readClaudeTranscriptTail(this.historyPath());
        autonomousClear = !tail.danglingTool;
        if (tail.danglingTool) this.update({ reason: `上一步结果不明：${tail.danglingTool.name} 可能执行了一半；不会自动重发` });
      } catch (error) { this.emit('action-error', '无人值守会话核对上一步失败：' + error.message); }
    }
    if (this.unreconciled && !this.options.meetingId && (this.options.autonomous !== true || autonomousClear)) {
      try { await this.reconcileFromHistory({ source: autonomousClear ? 'hub-autonomous' : 'hub' }); }
      // 失败就让它看得见：状态留在「待核对」，界面上的核对按钮仍然可用。
      catch (error) { this.emit('action-error', '上次任务自动核对未完成：' + error.message); }
    }
    this.refreshContext().catch(error => this.emit('action-error', '上下文用量读取失败：' + error.message));
    return this.runtime;
  }

  async submit(text, options = {}) {
    // 正在停止且还在等确认：几秒内自己结束，标 notSent 让输入框排队（提示盘点 S28）；停止超时、结果不明的不会自己解除，不标、照旧报错（审查 r3 P1-1）。
    if (this.cancellation) throw Object.assign(protocolError('正在停止，请等待原生会话确认后发送', 'CLAUDE_CANCELLING'), this.cancellation.unresolved ? {} : { notSent: true });
    const content = contentBlocks(text, options.attachments);
    await this.start();
    try{if(this.options.unifiedMcpContext)await require('./claude-session-tools').refreshClaudeTools(this);}
    catch{this.emit('action-error','外接工具刷新失败，请检查工具配置。');}
    if (this.runtime.configurationChange?.status === 'unknown') {
      throw protocolError('Claude 设置结果待核对，请等待原生回执或重连后再发送', 'CLAUDE_CONFIGURATION_UNKNOWN');
    }
    if (this.configurationChange) await this.configurationChange;
    if (this.reconnectPending || this.reconnecting) throw protocolError('Claude 正在重连', 'CLAUDE_RECONNECTING');
    if (this.closed || this.client.failure) throw this.client.failure || protocolError('Claude session closed', 'CLAUDE_CLOSED');
    if (this.unreconciled) throw protocolError('Claude submission requires reconciliation', 'CLAUDE_SUBMISSION_UNKNOWN');
    // 等启动、等改设置期间被停止：还没登记，不写。
    if (options.shouldSubmit && !options.shouldSubmit()) throw Object.assign(protocolError('本条已取消，消息未发出', 'CLAUDE_CANCELLED_BEFORE_SEND'), { stopped: true, notSent: true });
    const submissionId = options.clientSubmissionId || options.submissionId || randomUUID();
    const fingerprint = digest(content);
    const existing = this.records.get(submissionId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw protocolError('Submission ID reused with different content', 'CLAUDE_CONTENT_MISMATCH');
      return this.receipt(existing);
    }
    const record = { submissionId, userMessageId: randomUUID(), fingerprint, content, text,
      status: 'queued', createdAt: Date.now(), sendSeq: ++submitSeq, accepted: false, started: false, finalText: '',
      metadata: options.metadata || null, delegated: false,
      // The engine rewrites a command echo into its own envelope, so the echo
      // check below verifies the command name instead of the exact bytes.
      commandName: options.localCommand === true ? String(text).trim().split(/\s/)[0] : null,
      // 本人在界面亲手发的：用户点停止时若还排着没发，原文放回输入框（withdrawQueuedForStop）。
      // 受管会话按 channelSource，不受管的原生 Claude 由界面提交时带 userInput（main/ipc/prompt-submit-handlers.js）。
      userInput: options.channelSource === 'user' || options.userInput === true };
    record.ack = new Promise((resolve, reject) => { record.resolve = resolve; record.reject = reject; });
    // Queued callers get a visible queued receipt; eventual errors are also emitted.
    record.ack.catch(() => undefined);
    if (typeof options.shouldSubmit === 'function') record.shouldSubmit = options.shouldSubmit; // 排在上一轮后面时，出队写入前再问一次
    this.records.set(submissionId, record);
    this.queue.push(record);
    this.update({});
    try {
      if (this.options.persistSubmission) await this.options.persistSubmission({ ...this.receipt(record),
        text, content, metadata: record.metadata, createdAt: record.createdAt,
        ...(record.commandName ? { commandName: record.commandName } : {}) });
      record.durable = true;
    } catch (error) {
      this.queue = this.queue.filter(item => item !== record);
      record.status = 'rejected'; record.reject(error);
      this.update(this.active ? {} : { state: 'failed', reason: '无法保存 Claude 提交记录：' + error.message,
        submission: this.receipt(record) });
      this.emit('action-error', error.message);
      throw error;
    }
    if (this.closed) throw protocolError('Claude session closed while saving submission', 'CLAUDE_CLOSED');
    if (record.cancelled) {
      this.cancelBeforeSend(record);
      return record.ack;
    }
    if (this.canSteer(record, options)) return this.steer(record);
    const busy = !!this.active || this.activities.live().length > 0 || this.queue[0] !== record;
    this.pump().catch(error => this.disconnect(error));
    return busy ? this.receipt(record) : record.ack;
  }

  // 回合中途插话（2.1.322 实测）：回合在跑时再写一条 user 帧，CLI 会在当前工具结束后把它并进这一轮，
  // 回显带 isReplay、整轮只出一个 result，回答会照顾到插话内容 —— 与终端里边跑边打字一致。
  // 只对用户在界面亲手发的普通消息这样做；自动续跑、组队派话、斜杠命令仍排到下一轮。
  canSteer(record, options = {}) {
    const host = this.active;
    return options.channelSource === 'user' && options.steer !== false && !record.commandName
      && !record.shouldWrite && !record.beforeWrite && !!host && host.accepted && !TERMINAL.has(host.status)
      && this.queue[0] === record && !this.cancellation && !this.unreconciled && !this.reconnectPending
      && !this.reconnecting && !this.closed && !this.client?.failure && this.runtime.connection === 'connected';
  }

  steer(record) {
    const host = this.active;
    this.queue = this.queue.filter(item => item !== record);
    record.status = 'submitting'; record.submittedAt = Date.now(); record.writeStarted = true;
    record.steerOf = host.userMessageId;
    this.steering.push(record);
    this.update({});
    this.client.write({ type: 'user', uuid: record.userMessageId, session_id: this.sessionId,
      parent_tool_use_id: null, message: { role: 'user', content: record.content }, origin: { kind: 'human' } })
      .catch(error => this.disconnect(error));
    this.backstage.note('插话', 'Claude 在当前步骤结束后读到这条消息，并入本轮回答');
    return { ...this.receipt(record), sendStatus: 'steered', steer: true };
  }

  // 停止时撤回还没被引擎读到的插话（cancel_async_message，2.1.322 协议），与 interrupt 并行、总时限 3 秒。三种结果：
  //   引擎明确答「已撤回」→ 没发出：卡片标「插话未发出」、从待发箱拿掉，退回输入框可重发；
  //   引擎答撤不回（已读到）→ 它属于被停的这一轮，随本轮中断结束（settleStoppedSteer）；
  //   3 秒没答复 → 结果不明，标「插话待核对」：不从待发箱删、不提示重发、不提成新一轮；之后回显到了照样对上（见 message() 的 lateSteer）。
  // 三种都不由 Hub 提成新一轮。
  async withdrawSteering(client, budgetMs = STOP_BUDGET_MS, { returnToInput = false } = {}) {
    const pending = [...this.steering];
    if (!pending.length) return [];
    const returned = new Map();
    this.withdrawingSteer = true;
    const timeout = new Promise(resolve => { const t = setTimeout(() => resolve('timeout'), budgetMs); t.unref?.(); });
    try {
      await Promise.all(pending.map(async record => {
        let result;
        try { result = await Promise.race([client.control({ subtype: 'cancel_async_message', message_uuid: record.userMessageId }), timeout]); }
        catch (error) { this.emit('diagnostic', { type: 'steer-withdraw-failed', message: error.message }); result = 'timeout'; }
        if (!this.steering.includes(record)) return;
        if (result === 'timeout') { this.markSteerUnverified(record); return; }
        if (result?.cancelled !== true) { record.readByEngine = true; return; } // 引擎已读到：属于本轮
        this.steering = this.steering.filter(item => item !== record);
        clearTimeout(record.timer);
        this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, steerOf: record.steerOf, withdrawn: true }, () => {
          record.status = 'interrupted';
          this.update({});
        });
        record.reject(Object.assign(protocolError('已停止：这条插话没有发出' + (returnToInput ? '，原文放回输入框' : '，可在卡片上重发'), 'CLAUDE_STEER_WITHDRAWN'), { notSent: true }));
        this.backstage.note('插话', '已停止本轮，这条插话已撤回、没有发出' + (returnToInput ? '，原文放回输入框' : '，可重发'));
        if (returnToInput) returned.set(record, this.inputTextOf(record));
      }));
      // 用户点停止：引擎确认撤回的插话（本轮跑着时发的话）交给 interrupt，和排队的话合并成一次按发送顺序放回输入框。
      return pending.filter(record => returned.has(record) && returned.get(record))
        .map(record => ({ sendSeq: record.sendSeq || 0, text: returned.get(record) }));
    } finally {
      this.withdrawingSteer = false;
      this.pump().catch(error => this.disconnect(error));
    }
  }

  // 引擎在当前步骤结束后（纯文字回答则在本轮结束后）才读到。读到之前可以撤回（cancel_async_message）；
  // 「打断并发送」= 停本轮，这条撤回后排到队首、作为下一轮发出。返回 { ok, outcome } 给界面说明结果。
  findSteer(submissionId) {
    return this.steering.find(item => item.submissionId === submissionId) || null;
  }

  async withdrawSteer(submissionId) {
    const queued = this.queue.find(item => item.submissionId === submissionId && !item.writeStarted);
    if (queued) {
      this.queue = this.queue.filter(item => item !== queued);
      // withdrawn：待发箱据此拿掉这条（不然留在「已发」，交接时可能补发，窄审 P1）。
      this.cancelBeforeSend(queued, { withdrawn: true });
      queued.ack.catch(() => undefined);
      return { ok: true, outcome: 'withdrawn' };
    }
    const record = this.findSteer(submissionId);
    if (!record) return { ok: false, outcome: 'gone', error: '这句已经发给 Claude 处理，撤不回了' };
    if (!this.client || this.closed) return { ok: false, outcome: 'offline', error: 'Claude 连接不在，撤回结果无法确认' };
    let result;
    const timeout = new Promise(resolve => { const t = setTimeout(() => resolve('timeout'), STOP_BUDGET_MS); t.unref?.(); });
    this.steerWithdrawals = (this.steerWithdrawals || 0) + 1;
    try { result = await Promise.race([this.client.control({ subtype: 'cancel_async_message', message_uuid: record.userMessageId }), timeout]); }
    catch (error) { result = { error }; }
    finally { this.steerWithdrawals -= 1; queueMicrotask(() => this.pump().catch(error => this.disconnect(error))); }
    if (result?.error) return { ok: false, outcome: 'failed', error: '撤回没有完成：' + result.error.message };
    if (!this.steering.includes(record)) return { ok: false, outcome: 'gone', error: '这句已经发给 Claude 处理，撤不回了' };
    if (result === 'timeout') return { ok: false, outcome: 'timeout', error: 'Claude 没有答复撤回结果，这句可能已被读到' };
    if (result?.cancelled !== true) { record.readByEngine = true; return { ok: false, outcome: 'read', error: 'Claude 已经读到这句，撤不回了' }; }
    this.steering = this.steering.filter(item => item !== record);
    clearTimeout(record.timer);
    this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, steerOf: record.steerOf, withdrawn: true }, () => {
      record.status = 'interrupted';
      this.update({});
    });
    record.reject(Object.assign(protocolError('已撤回，未发送', 'CLAUDE_STEER_WITHDRAWN'), { notSent: true }));
    this.backstage.note('插话', '这条排队的话已撤回、没有发出');
    return { ok: true, outcome: 'withdrawn' };
  }

  // 「打断并发送」：先撤回（cancel_async_message）还没被读到的插话，撤回成功的按原先后顺序排到队首；
  // 只有这一句真的撤回了才打断本轮，它随后作为下一轮发出。引擎已读到这句（会在本轮里一起回答）或撤回没答复时，
  // 不打断、如实返回（窄审：不承诺「随后发出」；同会话其他插话不被停止一并撤掉，也不颠倒顺序）。
  async steerSendNow(submissionId) {
    const record = this.findSteer(submissionId);
    if (!record) {
      const queued = this.queue.find(item => item.submissionId === submissionId && !item.writeStarted);
      if (!queued) return this.active?.submissionId === submissionId
        ? { ok: true, outcome: 'sent' } : { ok: false, outcome: 'gone', error: '找不到这句，可能已经回答完了' };
      if (this.active?.writeStarted && !TERMINAL.has(this.active.status)) await this.interrupt();
      return { ok: true, outcome: 'requeued' };
    }
    if (!this.client || this.closed) return { ok: false, outcome: 'offline', error: 'Claude 连接不在，没有打断' };
    const client = this.client;
    // 只打断点击时这句所属的那一轮（窄审 r3）：等撤回答复期间旧轮结束、下一句已开跑时，不能把那一句误停掉。
    const clickedTurn = this.active && !TERMINAL.has(this.active.status) ? this.active : null;
    const pending = [...this.steering];
    const timeout = new Promise(resolve => { const t = setTimeout(() => resolve('timeout'), STOP_BUDGET_MS); t.unref?.(); });
    this.steerWithdrawals = (this.steerWithdrawals || 0) + 1;
    let results;
    try {
      results = await Promise.all(pending.map(item => Promise.race([
        client.control({ subtype: 'cancel_async_message', message_uuid: item.userMessageId }).catch(error => ({ error })), timeout])));
    } finally {
      this.steerWithdrawals -= 1;
      // 先把撤下的排好（下面同步完成），再在微任务里补一次 pump：撤回期间本轮已结束时由它接着发。
      queueMicrotask(() => this.pump().catch(error => this.disconnect(error)));
    }
    const cancelled = [];
    pending.forEach((item, index) => {
      if (!this.steering.includes(item)) return;
      const result = results[index];
      if (result?.cancelled === true) cancelled.push(item);
      else if (result !== 'timeout' && !result?.error) item.readByEngine = true;
    });
    if (cancelled.length) {
      this.steering = this.steering.filter(item => !cancelled.includes(item));
      this.requeueSteers(cancelled);
    }
    if (!cancelled.includes(record)) {
      if (record.readByEngine) return { ok: false, outcome: 'read', error: 'Claude 已经读到这句，会在这一轮里一起回答，没有打断' };
      if (!this.steering.includes(record)) return { ok: true, outcome: 'sent' };
      return { ok: false, outcome: 'timeout', error: 'Claude 没有答复撤回结果，这句可能已被读到，没有打断' };
    }
    if (clickedTurn && this.active === clickedTurn && clickedTurn.writeStarted && !TERMINAL.has(clickedTurn.status)) await this.interrupt();
    return { ok: true, outcome: 'requeued' };
  }

  // 撤回成功的插话改成正式提交，按原先后顺序排到队首。引擎已按旧 uuid 撤下它们，换新 uuid 再写，
  // 并通知宿主把待发箱里这条的 uuid 同步过去（重连对账按 uuid 找会话记录）。
  requeueSteers(records) {
    for (const record of records) {
      clearTimeout(record.timer);
      const previous = record.userMessageId;
      record.userMessageId = randomUUID();
      record.status = 'queued'; record.steerOf = null; record.writeStarted = false; record.submittedAt = 0; record.stopped = false;
      this.emit('submission-requeued', { clientSubmissionId: record.submissionId, userMessageId: record.userMessageId, previous });
    }
    this.queue = [...records, ...this.queue.filter(item => !records.includes(item))];
    this.update({});
    this.backstage.note('插话', `已撤回 ${records.length} 条排队的话，按原顺序作为下一轮发出`);
  }

  // 插话的回显：本轮还在跑 → 这条并入本轮（卡片上作为本轮的补充消息显示，不单开一轮）；
  // 本轮已先结束 → pump() 已把它提升成下一轮的正式提交，走普通回显确认。
  steerEcho(record, message) {
    if (!this.echoMatches(message, record)) {
      this.disconnect(protocolError('Claude 回显正文与本次提交不同', 'CLAUDE_CONTENT_MISMATCH'));
      record.status = 'content-mismatch';
      this.update({ submission: this.receipt(record) });
      return;
    }
    const host = this.active;
    this.steering = this.steering.filter(item => item !== record);
    const at = Date.now();
    record.accepted = true; record.status = 'completed'; record.acceptedAt = at; record.completedAt = at; record.receiptSource = 'echo';
    this.lifecycle('submission-accepted', record, { status: 'completed', accepted: true, acceptedAt: at, completedAt: at,
      steerOf: record.steerOf }, () => this.update({}));
    record.resolve(this.receipt(record));
    this.emit('item', { message, userMessageId: host?.userMessageId || record.userMessageId });
  }

  // 撤回没答复：结果不明，记「待核对」。不发 withdrawn（待发箱条目留着，按会话记录对账），不带 notSent（界面不提示重发），
  // 不留在插话列表（pump 不会提升它）；回显晚到时 message() 按 lateSteer 对上。
  markSteerUnverified(record) {
    this.steering = this.steering.filter(item => item !== record);
    clearTimeout(record.timer);
    (this.lateSteer ||= new Map()).set(record.userMessageId, record);
    // 走 lifecycle 落盘：重启后这条仍是「待核对」，不会被当成已发或未发。
    this.lifecycle('submission-unverified', record, { status: 'unknown', accepted: false, steerOf: record.steerOf, unverified: true }, () => {
      record.status = 'unknown';
      this.update({});
    });
    record.reject(protocolError('已停止：这条插话是否送达待核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN'));
    this.backstage.note('插话', '已停止本轮；这条插话引擎没答复撤回结果，记为待核对，不自动重发');
  }

  // 停止那一刻排着的插话，本轮结束后的收尾：引擎已读到的随本轮中断结束（算已送达，不再单开一轮）；
  // 其余（理论上撤回已全部有结论）按待核对处理。都不提成新一轮。
  settleStoppedSteer(record) {
    this.steering = this.steering.filter(item => item !== record);
    clearTimeout(record.timer);
    if (record.readByEngine) {
      const at = Date.now();
      record.accepted = true; record.status = 'interrupted'; record.acceptedAt = at; record.completedAt = at; record.receiptSource = 'withdraw-refused';
      this.lifecycle('submission-accepted', record, { status: 'interrupted', accepted: true, acceptedAt: at, completedAt: at, steerOf: record.steerOf },
        () => this.update({}));
      record.resolve(this.receipt(record));
      this.backstage.note('插话', '已停止本轮；这条插话引擎已读到，随本轮一起结束，不再单独跑');
      return;
    }
    this.markSteerUnverified(record);
  }

  async pump() {
    if (!this.active && this.steering.some(record => record.stopped)) {
      if (this.withdrawingSteer) return; // 撤回答复还没回来：先不动，答复或 3 秒到点后再收尾
      for (const record of this.steering.filter(item => item.stopped)) this.settleStoppedSteer(record);
    }
    // 只有「本轮自然先结束、没点停止」时才把排着的插话按下一轮接上（引擎本来就会这么跑）；停止中 / 停止后一律不提升。
    // 排队气泡上的撤回 / 打断并发送正在等引擎答复（窄审 r2）：这时本轮结束也先不提升——被撤下的那条引擎不会再跑，
    // 提升了就会误报已发、也不重写。答复回来后由那边的 finally 再 pump 一次。
    if (!this.active && this.steering.length && this.steerWithdrawals > 0) return;
    if (!this.active && this.steering.length && !this.cancellation && !this.closed && !this.unreconciled && !this.client?.failure) {
      // 本轮在插话被读到之前就结束了：CLI 会把它当成下一轮来跑。按正式提交等它的回显，不再写一遍。
      const record = this.steering.shift();
      record.steerOf = null;
      // 后面还排着的插话改挂到新的这一轮：CLI 若把几条排着的输入并成一轮，它们的回显会在这一轮里到达。
      for (const rest of this.steering) rest.steerOf = record.userMessageId;
      this.active = record;
      this.update({ state: 'starting', reason: '正在提交给 Claude', turnId: record.userMessageId, apiRetry: null,
        userMessageId: record.userMessageId, submission: this.receipt(record), requests: [], startedAt: 0, completedAt: 0 });
      record.timer = setTimeout(() => {
        this.receiptDeadline(record).catch(error => this.disconnect(error));
      }, this.options.submissionTimeoutMs || NATIVE_CONFIRMATION_MS);
      return;
    }
    if (this.active || this.steering.length || this.activities.live().length || this.closed || this.unreconciled || this.reconnectPending || this.client.failure || !this.queue[0]?.durable) return;
    const record = this.queue.shift();
    this.active = record;
    record.status = 'submitting';
    record.submittedAt = Date.now();
    record.speedTier = typeof this.runtime?.fastMode === 'boolean'
      ? (this.runtime.fastMode ? 'fast' : 'standard') : null;
    // Writing a submission is ordinary work in flight, not an uncertain result.
    // Publishing it as "unknown" made every send flash "本条提交待核对" and a
    // reconnect button. A crash here still leaves a non-idle snapshot, so a
    // restore continues to demand reconciliation; disconnect() still marks the
    // record unknown when the outcome really is unknown.
    this.update({ state: 'starting', reason: '正在提交给 Claude', turnId: record.userMessageId, apiRetry: null,
      userMessageId: record.userMessageId, submission: this.receipt(record), requests: [], startedAt: 0, completedAt: 0 });
    // Integration must persist this identity before handing bytes to the engine.
    try {
      if (this.options.persistSubmission) await this.options.persistSubmission({ ...this.receipt(record),
        text: record.text, content: record.content, metadata: record.metadata, createdAt: record.createdAt });
    } catch (error) {
      record.status = 'rejected'; record.reject(error); this.active = null;
      this.update({ state: 'failed', reason: '无法保存 Claude 提交记录：' + error.message, submission: this.receipt(record) });
      this.emit('action-error', error.message);
      // Do not advance following work across a failed persistence boundary.
      this.unreconciled = true;
      return;
    }
    if (this.closed) { record.reject(protocolError('Session closed before submission', 'CLAUDE_CLOSED')); return; }
    let stopped = false; try { stopped = !!record.shouldSubmit && !record.shouldSubmit(); } catch { /* 回调出错按没停处理，不当成连接故障 */ }
    if (record.cancelled || stopped) {
      // 被停止的带 withdrawn：待发箱据此拿掉这条，不然交接、重连时会把已经停掉的问题补发进来。
      this.cancelBeforeSend(record, stopped ? { withdrawn: true } : {}, stopped ? { stopped: true, notSent: true } : {});
      this.pump().catch(error => this.disconnect(error));
      return;
    }
    record.timer = setTimeout(() => {
      this.receiptDeadline(record).catch(error => this.disconnect(error));
    }, this.options.submissionTimeoutMs || NATIVE_CONFIRMATION_MS);
    try {
      record.writeStarted = true;
      await this.client.write({ type: 'user', uuid: record.userMessageId, session_id: this.sessionId,
        parent_tool_use_id: null, message: { role: 'user', content: record.content }, origin: { kind: 'human' } });
    } catch (error) { this.disconnect(error); }
  }

  // The deadline asks the engine's own transcript before calling the input
  // unknown: an API outage delays the echo, not the receipt.
  async receiptDeadline(record) {
    if (record.accepted || this.active !== record) return;
    if (await this.confirmFromHistory(record)) return;
    if (record.accepted || this.active !== record || this.closed) return;
    this.disconnect(protocolError('Claude 未确认本条输入，提交状态待核对', 'CLAUDE_SUBMISSION_TIMEOUT'));
  }

  // Receipt from the transcript row the engine wrote under this exact UUID and
  // content (see claude-receipt-probe). Only the same live writer and epoch may
  // use it; it never replays and never settles the turn's outcome.
  confirmFromHistory(record) {
    if (record.accepted) return Promise.resolve(true);
    if (this.active !== record || !record.writeStarted || this.closed) return Promise.resolve(false);
    if (record.historyProbe) return record.historyProbe;
    const client = this.client, epoch = this.runtime.epoch;
    record.historyProbe = (async () => {
      let verdict;
      try {
        verdict = await probeSubmissionReceipt(this.historyPath(), { sessionId: this.sessionId,
          userMessageId: record.userMessageId, matches: row => this.echoMatches(row, record) });
      } catch (error) {
        this.emit('diagnostic', { type: 'receipt-probe-failed', message: error.message });
        return false;
      }
      if (record.accepted) return true;
      if (verdict !== 'received' || this.closed || this.active !== record || this.client !== client
          || this.runtime.epoch !== epoch || client?.failure || this.reconnecting || this.reconnectPending) return false;
      this.acceptSubmission(record, 'history');
      return true;
    })().finally(() => { record.historyProbe = null; record.historyProbedAt = Date.now(); });
    return record.historyProbe;
  }

  acceptSubmission(record, source) {
    clearTimeout(record.timer);
    const recovery=this.lateAckRecovery;
    const confirmedLateAck=recovery?.record === record && recovery.client === this.client
      && recovery.epoch === this.runtime.epoch && this.runtime.connection === 'connected'
      && !this.client.failure && !this.reconnecting && !this.reconnectPending;
    record.accepted = true; record.status = 'accepted'; record.acceptedAt = Date.now(); record.receiptSource = source;
    this.lifecycle('submission-accepted', record, { status: 'accepted', accepted: true, acceptedAt: record.acceptedAt }, () => {
      // Exact receipt from the same live writer proves delivery even after the
      // local acknowledgement deadline. It cannot clear other failures.
      if (confirmedLateAck) {this.unreconciled=false;this.lateAckRecovery=null;}
      this.update({ state: this.unreconciled ? 'unknown' : 'starting', submission: this.receipt(record),
        reason: this.unreconciled ? 'Claude 已确认收到输入，但连接或历史状态仍需核对' : 'Claude 已收到输入，等待执行' });
    });
    if (source === 'history') this.backstage.note('提交确认', 'Claude 原生历史已记录这条输入；等待模型开始输出');
    record.resolve(this.receipt(record));
  }

  cancelBeforeSend(record, extra = {}, errorFields = {}) {
    this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, ...extra }, () => {
      this.queue = this.queue.filter(item => item !== record);
      if (this.active === record) this.active = null;
      record.status = 'interrupted';
      this.update({ state: 'interrupted', reason: '消息在发送前已取消', completedAt: Date.now(), submission: this.receipt(record) });
    });
    record.reject(Object.assign(protocolError('Claude submission cancelled before transmission', 'CLAUDE_SUBMISSION_CANCELLED'), errorFields));
  }

  disconnect(error) {
    if (this.closed) return;
    this.claudeTools?.dispose();
    if (this.cancellation) { clearTimeout(this.cancellation.timer); this.cancellation = null; }
    this.lateSteer?.clear(); // 旧连接上的待核对插话不再等这条流的回显，交给重连后的核对
    this.print('\n[连接中断] ' + (error && error.message || '') + '\n');
    this.unreconciled = true;
    const record = this.active;
    for (const steered of this.steering.splice(0)) {
      if (!TERMINAL.has(steered.status)) steered.status = 'unknown';
      steered.reject(error);
    }
    this.lateAckRecovery = error.code === 'CLAUDE_SUBMISSION_TIMEOUT' && record
      ? {record,client:this.client,epoch:this.runtime.epoch} : null;
    if (record) {
      clearTimeout(record.timer);
      if (!TERMINAL.has(record.status)) record.status = 'unknown';
      record.reject(error);
    }
    this.update({ connection: this.client?.failure ? 'disconnected' : this.runtime.connection,
      state: 'unknown', requests: [], reason: error.message,
      ...(this.runtime.cancellation ? {cancellation:{...this.runtime.cancellation,status:'unknown'}} : {}),
      submission: record ? this.receipt(record) : this.runtime.submission });
    // A missing receipt is a state, already shown by the composer, and a late
    // echo or transcript row may still clear it. As an action error it lingered
    // in red after that recovery -- only a reconnect cleared it.
    if (error.code === 'CLAUDE_SUBMISSION_TIMEOUT') this.backstage.note('提交确认', error.message, 'warning');
    else this.emit('action-error', error.message);
  }

  message(message) {
    if (this.closed) return;
    // /clear 会让引擎换一个新会话 id 继续跑（实测 2.1.322：先发 conversation_reset，之后的帧都带新 id；
    // reset 帧里的 new_conversation_id 与之后帧的 session_id 不一定相同，以之后帧为准）。
    // 不跟着换 id，后续输出全被当成外来会话丢掉，卡片变哑；兜底接管也会 resume 回旧对话。
    if (message.type === 'conversation_reset') {
      this.resetPending = { from: this.sessionId, hint: message.new_conversation_id || null,
        trigger: message.trigger || 'clear', at: Date.now() };
      this.emit('diagnostic', { type: 'conversation-reset', from: this.sessionId, hint: this.resetPending.hint });
      return;
    }
    if (message.session_id && message.session_id !== this.sessionId) {
      if (this.resetPending && UUID.test(message.session_id)) this.rebindSessionId(message.session_id, this.resetPending.trigger);
      else { this.emit('diagnostic', { type: 'foreign-session', sessionId: message.session_id }); return; }
    }
    if (message.type === 'result' && message.uuid && this.completedResultIds.has(message.uuid)) return;
    const identity = message.uuid && message.type + ':' + message.uuid;
    if (identity && this.seen.has(identity)) return;
    if (identity) {
      this.seen.add(identity);
      if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value);
    }
    // Account-level quota, not part of any turn: hand it to the account panel.
    if (message.type === 'rate_limit_event') { this.emit('rate-limit', message.rate_limit_info || null); return; }
    const record = this.active;
    let outputOwner = this.activities.owner(message, record);
    const isToolResult = message.type === 'user' && Array.isArray(message.message?.content)
      && message.message.content.some(block => block.type === 'tool_result');
    if (isToolResult) {
      if (!message.parent_tool_use_id) this.confirmScheduledWakeup(message.message?.content);
      if (outputOwner && !this.unreconciled) {
        this.activities.capture(outputOwner, message);
        this.persistLateOutput(outputOwner, message);
        this.emit('item', { message, userMessageId: outputOwner.userMessageId });
      }
      else this.emit('diagnostic', { type: 'unassociated-tool-result', messageId: message.uuid });
      return;
    }
    if (message.type === 'user' && !message.parent_tool_use_id && message.message?.role === 'user') {
      if (message.origin?.kind && message.origin.kind !== 'human') {
        // 后台任务通知只有在引擎空闲时才会被取出来单独跑一轮；主回合还在跑的
        // 时候 CLI 直接把它并进当前这一轮（原生 transcript 里记作
        // queue-operation remove / reason=absorbed_mid_turn），**不会**再回一条
        // 属于它自己的 result。为这种通知开一条后台活动就等于开一条永远等不到
        // 结局的记录 —— 2026-09-23 实测积了 77 条，把会话锁死在假的「工作中」，
        // 输出还因为归属歧义整轮不渲染。判据用引擎自己的判据：主回合在不在跑。
        //
        // 只对「续跑」类来源成立。channel 这种远端输入是另一场对话，它自己会有
        // result，并进主回合等于把别人的话算成这一轮的回答。
        const host = this.active;
        if (CONTINUATION_ORIGINS.has(message.origin.kind) && host && !TERMINAL.has(host.status) && !this.unreconciled) {
          // 不把通知正文塞进卡片：原生历史侧同样把 <task-notification> 过滤掉，
          // 这里只是让后续输出继续归主回合，不新增一行看不懂的用户消息。
          this.emit('item', { message, userMessageId: host.userMessageId });
          this.emit('diagnostic', { type: 'absorbed-continuation', origin: message.origin.kind,
            userMessageId: host.userMessageId });
          return;
        }
        // 引擎一次只跑一轮：新的注入回合开始，上一条还没结局的注入回合就不会
        // 再有结局。判它 unknown 并让状态变成「待核对」，卡片上立刻出现核对按钮，
        // 而不是无声无息地攒成一串永远清不掉的「工作中」。
        const abandoned = this.activities.abandonStale();
        const activity = this.activities.inject(message);
        if (abandoned.length) {
          this.activities.settleUnknown();
          this.backstage.note('后台活动', `${abandoned.length} 条后台活动没有收到结果，已记为结果未知；不会重发`);
        }
        this.update({});
        this.emit('item', { message, userMessageId: activity.userMessageId });
        return;
      }
      // 插话按 uuid 认：有在跑的一轮就并进这一轮（steerOf 跟着改成当前轮，避免挂在已结束的旧轮上对不上号）。
      const steered = this.steering.find(item => item.userMessageId === message.uuid);
      if (steered && record && !TERMINAL.has(record.status)) { steered.steerOf = record.userMessageId; this.steerEcho(steered, message); return; }
      if (steered && !record && this.echoMatches(message, steered)) {
        // 没有在跑的一轮（如停止后撤回还没答复时）引擎就读到了这条插话：它就是下一轮，按正式提交接上。
        this.steering = this.steering.filter(item => item !== steered);
        steered.steerOf = null; steered.status = 'submitting';
        for (const rest of this.steering) rest.steerOf = steered.userMessageId;
        this.active = steered;
        this.update({ state: 'starting', turnId: steered.userMessageId, userMessageId: steered.userMessageId, submission: this.receipt(steered),
          requests: [], startedAt: 0, completedAt: 0 });
        this.acceptSubmission(steered, 'echo');
        return;
      }
      const late = this.lateSteer?.get(message.uuid);
      if (late && this.echoMatches(message, late)) {
        // 停止时记为待核对的插话，回显晚到 = 引擎确实收到了：对上它，输出不丢。
        this.lateSteer.delete(message.uuid);
        late.cancelled = false;
        late.ack = new Promise((resolve, reject) => { late.resolve = resolve; late.reject = reject; }); late.ack.catch(() => undefined);
        if (record && !TERMINAL.has(record.status)) {
          // 这时另一轮在跑：按 uuid 精确对上这条插话本身（结清待核对与待发箱），仍挂在它原来那一轮上，不挂到正在跑的这一轮。
          const at = Date.now();
          late.accepted = true; late.status = 'completed'; late.acceptedAt = at; late.completedAt = at; late.receiptSource = 'echo';
          this.lifecycle('submission-accepted', late, { status: 'completed', accepted: true, acceptedAt: at, completedAt: at,
            steerOf: late.steerOf }, () => this.update({}));
          late.resolve(this.receipt(late));
          this.emit('item', { message, userMessageId: late.steerOf || late.userMessageId });
          this.backstage.note('插话', '停止时待核对的插话引擎已收到，已对上');
          return;
        }
        late.steerOf = null; late.status = 'submitting';
        this.active = late;
        this.update({ state: 'starting', turnId: late.userMessageId, userMessageId: late.userMessageId, submission: this.receipt(late),
          requests: [], startedAt: 0, completedAt: 0 });
        this.acceptSubmission(late, 'echo');
        this.backstage.note('插话', '停止时待核对的插话引擎已收到，按引擎开的这一轮接上');
        return;
      }
      if (!record || message.uuid !== record.userMessageId) {
        this.emit('diagnostic', { type: 'unmatched-user', userMessageId: message.uuid }); return;
      }
      if (!this.echoMatches(message, record)) {
        this.disconnect(protocolError('Claude 回显正文与本次提交不同', 'CLAUDE_CONTENT_MISMATCH'));
        record.status = 'content-mismatch';
        this.update({ submission: this.receipt(record) }); return;
      }
      // Already accepted from the transcript: the echo only confirms it again.
      if (record.accepted) { clearTimeout(record.timer); return; }
      this.acceptSubmission(record, 'echo');
      return;
    }
    if (message.type === 'system') {
      // Every engine frame while the input is unconfirmed is a cheap moment to
      // look for the transcript row -- the first ones (init, status=requesting)
      // arrive within half a second, long before a slow API lets the echo out.
      if (record && !record.accepted && record.writeStarted && !record.historyProbe
          && Date.now() - (record.historyProbedAt || 0) >= 2000) {
        this.confirmFromHistory(record).catch(error => this.emit('diagnostic', { type: 'receipt-probe-failed', message: error.message }));
      }
      if (message.subtype === 'api_retry' && record) {
        this.update({ apiRetry: { attempt: Number(message.attempt) || 0, maxRetries: Number(message.max_retries) || 0,
          status: Number(message.error_status) || null, error: message.error || null,
          delayMs: Number(message.retry_delay_ms) || 0, at: Date.now(), userMessageId: record.userMessageId } });
      }
      // 引擎自己改了权限模式（2.1.322 实测：批准 ExitPlanMode 后发 status 帧 permissionMode=default）：
      // 跟着改，否则卡片旁「计划模式」横幅一直挂着、下一轮还以为在计划模式。
      if (message.subtype === 'status' && typeof message.permissionMode === 'string' && message.permissionMode
          && message.permissionMode !== this.runtime.permissionMode) {
        this.update({ permissionMode: message.permissionMode });
      }
      if (message.subtype === 'init') {
        this.update({ actualModel: message.model, capabilities: {
          tools: message.tools || [], commands: message.slash_commands || [], mcpServers: message.mcp_servers || [],
          skills: message.skills || [], plugins: message.plugins || [],
          // 「启动加载」浮层：子 Agent 类型、模型、权限模式、输出风格（init 帧原样，拿不到就空）。
          agents: Array.isArray(message.agents) ? message.agents.map(String) : [],
          model: typeof message.model === 'string' ? message.model : '',
          permissionMode: typeof message.permissionMode === 'string' ? message.permissionMode : '',
          outputStyle: typeof message.output_style === 'string' ? message.output_style : '',
          cliVersion: message.claude_code_version || '',
          epoch: this.runtime.epoch, sessionId: this.sessionId, observedAt: Date.now() } });
        // init 帧是本地 CLI 版本唯一可靠的来源，模型下拉靠它判断哪些新模型被
        // 版本挡住；顺带在缓存过期时后台刷新官方模型目录，这样「开一个新会话」
        // 就足以发现当天发布的新模型。内部不抛、不等网络。
        noteSessionStart(message.claude_code_version);
      }
      // 自动 / 手动压缩记在这一轮上（卡片插一行「已自动压缩：180k → 40k」，压缩后 token 取下一次模型调用的输入）。
      if (message.subtype === 'compact_boundary') {
        const owner = record || outputOwner;
        if (owner) {
          if (!Array.isArray(owner.compactions)) owner.compactions = [];
          const meta = message.compact_metadata || {};
          owner.compactions.push({ trigger: typeof meta.trigger === 'string' ? meta.trigger : null,
            preTokens: Number.isFinite(Number(meta.pre_tokens)) ? Number(meta.pre_tokens) : null, at: Date.now() });
        }
      }
      if (message.subtype === 'task_started' && message.task_id) {
        const owner = this.activities.toolOwners.get(message.tool_use_id) || outputOwner;
        // 描述和起始时间给侧栏「等后台」用：常驻命令靠描述排除，悬停写出在等什么。
        this.tasks.set(message.task_id, { id: message.task_id, type: message.task_type,
          ...(typeof message.description === 'string' && message.description ? { description: message.description.slice(0, 160) } : {}),
          startedAt: Date.now(), ...(message.tool_use_id ? { toolUseId: message.tool_use_id } : {}),
          submissionId: owner?.submissionId || null, userMessageId: owner?.userMessageId || null });
      } else if (message.subtype === 'task_notification'
          || (message.subtype === 'task_updated' && TASK_TERMINAL.has(message.patch?.status))) {
        const ended = this.tasks.get(message.task_id);
        if (ended) {
          this.endedTasks.set(message.task_id, { ...ended, endedAt: Date.now() });
          if (this.endedTasks.size > 64) this.endedTasks.delete(this.endedTasks.keys().next().value);
        }
        this.tasks.delete(message.task_id);
      }
      this.captureSystemFrame(message, outputOwner);
      this.update({});
      this.emit('item', { message, userMessageId: record?.userMessageId || null });
      return;
    }
    if (message.type === 'result') {
      const origin = message.origin?.kind || 'human';
      if (origin !== 'human') {
        if (!message.session_id || this.unreconciled) return;
        const activity = this.activities.finish(message);
        if (message.uuid) this.completedResultIds.add(message.uuid);
        this.update({ requests: this.runtime.requests.filter(r => r.activityId !== activity.userMessageId) });
        this.emit('item', { message, userMessageId: activity.userMessageId });
        this.emit('diagnostic', { type: 'background-result', resultId: message.uuid, origin });
        this.pump().catch(error => this.disconnect(error));
        return;
      }
      if (!record || !record.accepted || this.unreconciled || !message.session_id) {
        this.emit('diagnostic', { type: 'unmatched-result', resultId: message.uuid }); return;
      }
      this.activities.resolveSegment(record);
      this.finish(record, message); return;
    }
    // A root assistant frame with no owner is the start of an engine-initiated
    // turn whose injected input has not been replayed yet (see beginProvisional).
    if (!outputOwner && !record && !this.unreconciled && !message.parent_tool_use_id
        && (message.type === 'assistant' || message.type === 'stream_event')) {
      outputOwner = this.activities.beginProvisional();
      this.update({});
    }
    if (!outputOwner || (!outputOwner.nativeActivity && !outputOwner.accepted) || this.unreconciled) {
      this.emit('diagnostic', { type: 'unassociated-event', messageType: message.type }); return;
    }
    if (message.type === 'assistant' || message.type === 'stream_event') {
      if (this.runtime.apiRetry) this.update({ apiRetry: null });
      this.activities.capture(outputOwner, message);
      if (message.type === 'assistant') this.persistLateOutput(outputOwner, message);
      if (outputOwner === record && !record.started && !message.parent_tool_use_id && !this.activities.ambiguous) {
        record.started = true;
        record.startedAt = Date.now();
        this.update({ state: this.runtime.requests.length ? 'waiting' : 'running', startedAt: record.startedAt, reason: null });
        this.lifecycle('agent-turn-started', record, { status: 'running', accepted: true, startedAt: record.startedAt });
      }
      if (message.type === 'assistant') {
        if (!message.parent_tool_use_id) this.noteScheduledWakeup(message.message?.content);
        // 2026-11-20：原来每条回复整帧存进 this.items，没有任何地方读、也从不删，长会话主进程内存只增不减；已去掉。
        if (typeof message.message?.model === 'string' && message.message.model) outputOwner.model = message.message.model;
        // A slash command is executed by the engine itself and answered with a
        // local_command_source frame instead of a model reply. Keep that output
        // separate so the composer can report it as a command result.
        if (typeof message.local_command_source === 'string') {
          outputOwner.localCommand = true;
          const rendered = textOf(message.message?.content) || message.local_command_source;
          outputOwner.commandOutput = outputOwner.commandOutput ? outputOwner.commandOutput + '\n' + rendered : rendered;
        }
        if (!message.parent_tool_use_id && !this.activities.ambiguous) outputOwner.finalText = textOf(message.message?.content);
      }
      const delta = message.type === 'stream_event' && message.event?.delta?.type === 'text_delta'
        ? message.event.delta.text : null;
      if (delta) this.print(delta);
      this.emit('item', { message, userMessageId: outputOwner.userMessageId });
    } else this.emit('diagnostic', { type: 'unsupported-event', messageType: message.type });
  }

  // 模型排了定时唤醒（ScheduleWakeup，/loop 自定节奏）：记下预计唤醒时刻，侧栏显示「定时 HH:MM」。
  // 唤醒时刻过了且没再排，显示端按 TIMER_GRACE_MS 自然消失；stop:true 立即清掉。
  // 调用先记下，工具回执成功才落标（调用被拒或出错时不显示一个不会发生的定时）。
  noteScheduledWakeup(content) {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_use' || block.name !== 'ScheduleWakeup' || !block.id) continue;
      const input = block.input || {};
      if (!this.pendingWakeups) this.pendingWakeups = new Map();
      if (this.pendingWakeups.size > 16) this.pendingWakeups.clear();
      if (input.stop === true) { this.pendingWakeups.set(block.id, null); continue; }
      const delay = Number(input.delaySeconds);
      if (!Number.isFinite(delay) || delay <= 0) continue;
      const seconds = Math.min(3600, Math.max(60, delay));
      this.pendingWakeups.set(block.id, { seconds, reason: typeof input.reason === 'string' ? input.reason.slice(0, 120) : '' });
    }
  }
  confirmScheduledWakeup(content) {
    if (!this.pendingWakeups?.size || !Array.isArray(content)) return;
    for (const block of content) {
      if (!block || block.type !== 'tool_result' || !this.pendingWakeups.has(block.tool_use_id)) continue;
      const value = this.pendingWakeups.get(block.tool_use_id);
      this.pendingWakeups.delete(block.tool_use_id);
      if (block.is_error) continue;
      this.update({ scheduledWakeup: value ? { at: Date.now() + value.seconds * 1000, setAt: Date.now(), reason: value.reason } : null });
    }
  }

  // Hook 起止与子 Agent 任务进度进本轮记录，卡片和其他 Hub 窗口都从记录里读。
  // 任务帧按发起它的工具调用归属；task_updated 不带工具编号，按 task_started 记下的归属找。
  captureSystemFrame(message, outputOwner) {
    if (this.unreconciled) return;
    const frame = hubSystemFrame(message);
    if (!frame) return;
    if (!this.taskRecords) this.taskRecords = new Map();
    if (!this.hookRecords) this.hookRecords = new Map();
    let owner = outputOwner;
    // Hook 结果帧可能在回合结束后才到：按开始时记下的归属找回那一轮，保证「运行中」能被结果覆盖。
    if (frame.subtype === 'hub_hook') {
      owner = this.hookRecords.get(frame.hookId) || outputOwner;
      if (message.subtype === 'hook_response') this.hookRecords.delete(frame.hookId);
      else if (owner) {
        this.hookRecords.set(frame.hookId, owner);
        if (this.hookRecords.size > 256) this.hookRecords.delete(this.hookRecords.keys().next().value);
      }
    }
    if (frame.subtype === 'hub_task') {
      owner = this.activities.toolOwners.get(message.tool_use_id) || this.taskRecords.get(frame.taskId) || outputOwner;
      if (message.subtype === 'task_notification') this.taskRecords.delete(frame.taskId);
      else if (owner) {
        this.taskRecords.set(frame.taskId, owner);
        if (this.taskRecords.size > 256) this.taskRecords.delete(this.taskRecords.keys().next().value);
      }
    }
    if (!owner) return;
    this.activities.capture(owner, frame);
    // 回合已结束的后台子 Agent 会持续发 task_progress：只更新内存，不逐帧写盘；
    // 开始、状态变化和完成通知照常落盘，完成帧合并了之前的进度字段。
    if (message.subtype === 'task_progress') return;
    const stored = owner.messages?.get(frame.uuid);
    // 回合结束后才开始的 Hook：「运行中」不落盘，等结果帧（拦截 / 出错 / 有输出 / 覆盖先前的运行中）再写一次。
    if (stored && !(stored.subtype === 'hub_hook' && stored.status === 'running')) this.persistLateOutput(owner, stored);
  }

  finish(record, message) {
    clearTimeout(record.timer);
    const interrupted = ['aborted_streaming', 'aborted_tools'].includes(message.terminal_reason);
    const failed = message.is_error === true || message.subtype !== 'success';
    const status = interrupted ? 'interrupted' : failed ? 'failed' : 'completed';
    const completedAt = Date.now();
    record.resultId = message.uuid;
    record.finalText = typeof message.result === 'string' ? message.result : record.finalText;
    // The engine reports this turn's tokens on the result frame; the cards
    // showed them for every Claude turn before the native transport.
    if (message.usage && typeof message.usage === 'object') record.usage = message.usage;
    record.result = message;
    const reason = failed ? (message.errors?.join('; ') || message.result || message.subtype) : null;
    this.lifecycle('agent-turn-complete', record, { status, text: record.finalText,
      accepted: true, completedAt, transcriptMessages: [...(record.messages?.values() || [])],
      providerResultId: message.uuid, result: message }, () => {
      record.status = status;
      record.completedAt = completedAt;
      if (message.uuid) this.completedResultIds.add(message.uuid);
      this.active = null;
      this.update({ state: status, completedAt, apiRetry: null,
        requests: this.runtime.requests.filter(r => r.submissionId !== record.submissionId), reason,
        submission: this.receipt(record), resultId: message.uuid });
    });
    if (this.options.historyTitle) {
      try { this.rename(this.options.historyTitle); }
      catch (error) { this.emit('action-error', 'Hub 名称已保存；Claude 历史同步失败：' + error.message); }
    }
    this.refreshContext().catch(error => this.emit('action-error', '上下文用量读取失败：' + error.message));
    this.pump().catch(error => this.disconnect(error));
  }

  // Only frames that arrive after the record settled need their own durable
  // write; frames of a running record are covered by its terminal snapshot.
  // Each late frame is appended alone -- re-saving the whole transcript per
  // frame grew one session's journal to 378 MB (measured 2026-09-13).
  persistLateOutput(record, frame) {
    if (!TERMINAL.has(record.status)) return;
    if (record.nativeActivity) this.activities.saveAppended(record, frame);
    else this.lifecycle('transcript-appended', record, { status: record.status, text: record.finalText,
      transcriptAppend: [frame] });
  }

  request(message) {
    if (this.cancellation) {
      this.client.respond(message.request_id, this.options.structured === true && message.request?.subtype === 'elicitation' ? { action: 'cancel' }
        : {behavior:'deny',message:'该轮正在停止，旧请求已取消'})
        .catch(error=>this.disconnect(error));
      return;
    }
    const r = message.request;
    // 只有结构化会话的界面会作答表单；其余会话（含旧卡片试点）保持原样：直接回错「尚未支持」。
    if (r.subtype === 'elicitation' && this.options.structured === true) {
      // MCP 服务要用户填表或去浏览器登录（2.1.322 实测经 control_request 下发，回 {action, content}）。
      // 与工具审批同一条请求列表：卡片旁表单作答，状态行显示「等你回答」。
      const owner = this.activities.current || this.active;
      const request = { id: message.request_id, submissionId: owner?.submissionId || null,
        activityId: owner?.nativeActivity ? owner.userMessageId : null, epoch: this.runtime.epoch,
        method: 'claude/elicitation', params: { serverName: r.mcp_server_name || '', message: r.message || '',
          mode: r.mode === 'url' ? 'url' : 'form', url: r.url || '', elicitationId: r.elicitation_id || null,
          requestedSchema: r.requested_schema || null, propertyOrder: Array.isArray(r.property_order) ? r.property_order : null,
          title: r.title || r.display_name || '', description: r.description || '' }, raw: r };
      this.update({ state: 'waiting', requests: [...this.runtime.requests, request], reason: null });
      return;
    }
    if (r.subtype !== 'can_use_tool') {
      const reason = 'Hub 尚未支持 Claude 控制请求：' + r.subtype;
      this.emit('action-error', reason);
      this.client.respond(message.request_id, null, reason).catch(error => this.disconnect(error));
      return;
    }
    let displayName=r.tool_name,suggestions=r.permission_suggestions;
    if(this.claudeTools && typeof r.tool_name==='string' && r.tool_name.startsWith('mcp__hubtools__')){
      const alias=r.tool_name.slice('mcp__hubtools__'.length);
      const gateway=this.claudeTools;
      let route;
      try{
        // A tool can be disabled while Claude is still answering this turn.
        if(!gateway.closed){
          gateway.sync();
          route=gateway.routes.get(alias)||gateway.connected.get(alias);
        }
      }catch{
        this.client.respond(message.request_id,{behavior:'deny',message:'无法刷新工具清单，请检查配置后重试。'})
          .catch(error=>this.disconnect(error));
        return;
      }
      // Claude may retain an old schema after tools/list_changed.
      if(!route){
        this.client.respond(message.request_id,{behavior:'deny',message:'工具已停用或发生变化，请重新查找。'})
          .catch(error=>this.disconnect(error));
        return;
      }
      if(route.tool===null){
        // Startup consent is separately enforced inside the gateway.
        this.client.respond(message.request_id,{behavior:'allow',updatedInput:{}}).catch(error=>this.disconnect(error));
        return;
      }
      displayName=route.server+' / '+route.tool;
      // Never persist a server-wide grant for our multiplexed endpoint.
      const offered=Array.isArray(suggestions)&&suggestions.some(s=>
        s?.type==='addRules'&&s.behavior==='allow'&&Array.isArray(s.rules)&&
        s.rules.some(rule=>!rule?.ruleContent&&[r.tool_name,'mcp__hubtools','mcp__hubtools__*'].includes(rule?.toolName)));
      suggestions=offered?[{type:'addRules',behavior:'allow',destination:'session',
        rules:[{toolName:r.tool_name}]}]:[];
    }
    const owner = this.activities.toolOwners.get(r.tool_use_id) || this.activities.current || this.active;
    const request = { id: message.request_id, submissionId: owner?.submissionId || null,
      activityId: owner?.nativeActivity ? owner.userMessageId : null,
      epoch: this.runtime.epoch, method: r.tool_name === 'AskUserQuestion'
      ? 'claude/requestUserInput' : 'claude/requestApproval', params: { ...r.input,
        toolName: displayName, toolUseId: r.tool_use_id, suggestions }, raw: r };
    this.update({ state: 'waiting', requests: [...this.runtime.requests, request], reason: null });
  }

  async respond(requestId, decision, identity = null) {
    if (this.cancellation) throw protocolError('该轮正在停止，审批已失效', 'CLAUDE_STALE_REQUEST');
    const request = this.runtime.requests.find(r => r.id === requestId);
    if (!request) throw protocolError('Claude request no longer active', 'CLAUDE_STALE_REQUEST');
    if (identity && (identity.epoch !== request.epoch || identity.submissionId !== request.submissionId)) {
      throw protocolError('Claude request belongs to a different turn or connection', 'CLAUDE_STALE_REQUEST');
    }
    const confirm=this.toolConfirmations?.get(requestId);
    if(confirm){confirm(decision?.behavior==='allow');return;}
    let response, stale;
    if (request.method === 'claude/elicitation') {
      // 表单按 MCP 给的字段表校验后原样交回；登录（url）类只有「已完成 / 不登录」，没有字段。
      response = request.params.mode === 'url' && decision?.action === 'accept' ? { action: 'accept' }
        : require('./acp-elicitation').validateElicitation(decision, request.params.requestedSchema || { type: 'object', properties: {} });
      stale = { action: 'cancel' };
    } else {
      if (!decision || !['allow', 'deny'].includes(decision.behavior)) throw new Error('Explicit allow/deny decision required');
      response = decision.behavior === 'deny' ? { behavior: 'deny', message: decision.message || '用户拒绝' }
        : { behavior: 'allow', updatedInput: decision.updatedInput || request.raw.input };
      // 规则只随「允许」交回，且只能是 Claude 随这条请求给的建议规则（或计划审批的「自动改文件」），落点一律本会话：
      // 渲染层或其他 IPC 调用方都不能借此提权或往项目 / 用户设置里写永久规则。
      if (decision.behavior === 'allow' && decision.updatedPermissions) response.updatedPermissions = allowedPermissionUpdates(request, decision.updatedPermissions);
      stale = {behavior:'deny',message:'原操作已失效，未继续执行'};
    }
    let revoked = false;
    await this.client.respond(requestId, response, null, value => {
      revoked = !!this.cancellation || this.closed || request.epoch !== this.runtime.epoch
        || this.runtime.connection !== 'connected' || !this.runtime.requests.includes(request);
      return revoked ? stale : value;
    });
    if (revoked) throw protocolError('该轮操作已失效，未继续执行', 'CLAUDE_STALE_REQUEST');
    const requests = this.runtime.requests.filter(r => r.id !== requestId);
    // 表单 / 登录请求不是工具审批，不进批准记录。
    if (request.method === 'claude/elicitation') {
      const stillOwns = request.epoch === this.runtime.epoch && request.submissionId === (this.active?.submissionId || null);
      this.update({ requests, ...(stillOwns ? { state: this.unreconciled ? 'unknown'
        : requests.length ? 'waiting' : this.active?.accepted ? 'running' : this.runtime.state } : {}) });
      return;
    }
    // 「批准记录」：本会话批过 / 拒过的权限（最近 40 条，只留工具、参数摘要、范围与规则，不留原始参数）。
    const toolName = String(request.params?.toolName || request.raw?.tool_name || '工具');
    const rules = Array.isArray(response.updatedPermissions) ? response.updatedPermissions.map(rule => ({ type: String(rule?.type || ''),
      behavior: String(rule?.behavior || ''), destination: String(rule?.destination || ''),
      rules: (Array.isArray(rule?.rules) ? rule.rules : []).map(r => ({ toolName: String(r?.toolName || ''), ruleContent: r?.ruleContent == null ? '' : String(r.ruleContent).slice(0, 200) })),
      mode: rule?.mode ? String(rule.mode) : '' })) : [];
    const approval = { id: String(requestId), tool: toolName, detail: require('./channel/tool-activity').toolDetail(toolName, request.raw?.input || {}),
      decision: response.behavior, scope: rules.length ? 'session' : 'once', rules, at: Date.now() };
    const approvals = [...(Array.isArray(this.runtime.approvals) ? this.runtime.approvals : []), approval].slice(-40);
    const stillOwnsTurn = request.epoch === this.runtime.epoch && request.submissionId === (this.active?.submissionId || null);
    this.update({ requests, approvals, ...(stillOwnsTurn ? { state: this.unreconciled ? 'unknown'
      : requests.length ? 'waiting' : this.active?.accepted ? 'running' : this.runtime.state } : {}) });
  }

  // 超时的停止只剩一个「结果待核对」的标记，它不该继续冒充「正在停止」去挡住
  // 核对和后续操作。清掉它不等于认定 Claude 已停 —— 状态仍然是 unknown。
  // 剥掉 Hub 自己附的规则 / 记忆索引外壳，只还用户亲手打的字。
  inputTextOf(record) {
    if (typeof record?.text !== 'string' || !record.text.trim()) return '';
    let clean = record.text;
    try { clean = require('./synthetic-user-filter').splitHubEnvelopes(record.text).text || record.text; } catch {}
    return clean.trim();
  }

  // 用户点停止时，排在本轮后面、还没写进引擎的本人原话：撤回（不在停下后照发），原文按顺序交回输入框。
  withdrawQueuedForStop() {
    const queued = this.queue.filter(record => record !== this.active && !record.writeStarted && record.userInput);
    const items = [];
    for (const record of queued) {
      this.lifecycle('submission-cancelled', record, { status: 'interrupted', accepted: false, withdrawn: true, returnedToInput: true }, () => {
        this.queue = this.queue.filter(item => item !== record);
        record.status = 'interrupted';
      });
      record.reject(Object.assign(protocolError('已停止：这条排队的话没有发出，原文放回输入框', 'CLAUDE_SUBMISSION_CANCELLED'), { notSent: true }));
      const clean = this.inputTextOf(record);
      if (clean) items.push({ sendSeq: record.sendSeq || 0, text: clean });
    }
    return items;
  }

  clearUnresolvedStop() {
    if (!this.cancellation?.unresolved) return false;
    clearTimeout(this.cancellation.timer);
    this.cancellation = null;
    this.update({ cancellation: null });
    return true;
  }

  async interrupt({ userStop = false } = {}) {
    for(const finish of this.toolConfirmations?.values()||[])finish(false);
    if (this.cancellation) return {requested:true};
    if (this.runtime.connection === 'connecting' && this.client) {
      await this.close();
      this.update({ state: 'interrupted', connection: 'disconnected', requests: [], reason: 'Claude 启动已取消' });
      return { requested: true, cancelledStartup: true };
    }
    if (this.runtime.connection !== 'connected') await this.start();
    if (this.cancellation) return {requested:true};
    const pending = this.active || this.queue[0];
    if (pending && !pending.writeStarted) {
      pending.cancelled = true;
      return { requested: true, cancelledBeforeSend: true };
    }
    if (!this.active && !this.runtime.requests.length && !this.activities.live().length && !this.tasks.size) {
      return { interrupted: false, reason: 'idle' };
    }
    const client=this.client, epoch=this.runtime.epoch, requestedAt=Date.now(), structured=this.options.structured === true;
    const cancellation={epoch,requestedAt,deadlineAt:requestedAt+(this.options.cancelTimeoutMs || NATIVE_CONFIRMATION_MS),
      hadWork:!!(this.active || this.activities.pending().length || this.tasks.size)};
    this.cancellation=cancellation;
    const requests=this.runtime.requests;
    // 点停止之前就排在本轮后面、还没写进引擎的话：停止时一并撤回，不在停下后照发；本人亲手发的原文放回输入框
    // （多条按顺序拼回，与 Claude CLI 按 Esc 把排队内容还给输入框一致）。点停止之后才发的话不在这里（等停稳后照发）。
    // 只在用户点停止时撤回；换号 / 重连等内部调用的停止不动排队，按原合同交给重连核对。
    const queuedReturned=userStop?this.withdrawQueuedForStop():[];
    // 同一次停止撤回的排队话与插话只推一次（界面按 at 去重，分两次推会丢后一批），按原发送顺序拼回。
    let returnPublished=false;
    const publishReturned=(steerItems=[])=>{
      if(returnPublished||!userStop)return; returnPublished=true;
      const items=[...queuedReturned,...(Array.isArray(steerItems)?steerItems:[])].sort((a,b)=>a.sendSeq-b.sendSeq);
      // at 严格递增：界面按 at 认「新的一次停止」，两次停止落在同一毫秒也不会被当成同一次而丢掉。
      if(items.length)this.update({returnedToInput:{at:Math.max(requestedAt,(this.runtime.returnedToInput?.at||0)+1),texts:items.map(item=>item.text)}});
    };
    this.update({requests:[],cancellation:{status:'pending',userMessageId:this.active?.userMessageId || null,
      requestedAt,deadlineAt:cancellation.deadlineAt}});
    const failCancellation = error => {
      if (this.cancellation !== cancellation || this.client !== client || this.runtime.epoch !== epoch) return;
      if (structured && cancellation.unresolved) return; // 并行动作与外层 catch 可能各报一次：只记一次
      // Elapsed time cannot prove that the writer stopped. Keep consuming the
      // same stream so its terminal receipt can still settle this cancellation.
      // 但从这一刻起它不再是「正在停止」，而是「停止结果待核对」：写入闸门照旧
      // 关着，核对这条出路必须打开，否则会话再也回不来。
      cancellation.unresolved = true;
      this.update({state:'unknown',reason:error.message,
        cancellation:{...this.runtime.cancellation,status:'unknown'}});
      this.emit('action-error', error.message);
    };
    cancellation.timer=setTimeout(()=>failCancellation(protocolError('Claude 停止未在期限内确认，结果待核对；不会自动重发','CLAUDE_CANCEL_TIMEOUT')),
      Math.max(1,cancellation.deadlineAt-Date.now()));
    if (!structured) {
      // 非结构化会话（含旧卡片试点）：写出顺序与改动前一致——逐个拒绝待批请求、逐个 stop_task、最后 interrupt。
      try {
        for (const record of this.steering) record.stopped = true;
        for (const request of requests) if(client.requests?.has(request.id))
          await client.respond(request.id,{behavior:'deny',message:'用户已停止本轮'});
        for (const task of this.tasks.values()) await client.control({ subtype: 'stop_task', task_id: task.id });
        await client.control({ subtype: 'interrupt' });
        publishReturned(await this.withdrawSteering(client, STOP_BUDGET_MS, { returnToInput: userStop }));
      } catch (error) { publishReturned(); failCancellation(error); throw error; }
      return { requested: true };
    }
    try {
      // 停止第一个写出（写队列按调用顺序）：interrupt 不排在拒绝待批请求、stop_task、撤回插话后面。
      const interrupting = client.control({ subtype: 'interrupt' });
      // 停止那一刻排着的插话一律不再提成新一轮（见 pump / settleStoppedSteer）。
      for (const record of this.steering) record.stopped = true;
      // 其余并行：待批请求拒绝 / 表单取消（写入时再核对一次停止状态）、后台任务 stop_task、撤回还没被读到的插话。
      const steerWithdraw = this.withdrawSteering(client, STOP_BUDGET_MS, { returnToInput: userStop });
      steerWithdraw.then(publishReturned, () => publishReturned());
      const others = [
        ...requests.filter(request => client.requests?.has(request.id)).map(request => client.respond(request.id,
          request.method === 'claude/elicitation' ? { action: 'cancel' } : {behavior:'deny',message:'用户已停止本轮'})),
        ...[...this.tasks.values()].map(task => client.control({ subtype: 'stop_task', task_id: task.id })),
        steerWithdraw,
      ];
      const all = Promise.all([interrupting, ...others]);
      all.catch(failCancellation); // 3 秒后才失败的照样记为「停止结果待核对」
      // 总共最多等 3 秒；停止是否生效只认引擎的 terminal_reason，超时由 cancellation.timer 兜底。
      let budget;
      try { await Promise.race([all, new Promise(resolve => { budget = setTimeout(resolve, STOP_BUDGET_MS); budget.unref?.(); })]); }
      finally { clearTimeout(budget); }
    } catch (error) { publishReturned(); failCancellation(error); throw error; }
    return { requested: true }; // Only the terminal_reason confirms interruption.
  }

  async changeConfiguration(request, apply) {
    const client = this.client, epoch = this.runtime.epoch;
    const response = client.control(request, undefined, {reconcileLate:true});
    let reportedUnknown = false;
    const confirmation = (response.confirmation || response).then(value => {
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch) {
        throw protocolError('旧连接的设置回执已失效', 'CLAUDE_STALE_CONFIGURATION');
      }
      return apply(value);
    });
    const pending = confirmation.finally(() => {
      if (this.configurationChange !== pending) return;
      this.configurationChange = null;
      if (!this.closed && this.client === client && this.runtime.epoch === epoch) this.update({configurationChange:null});
    });
    pending.catch(error => { if (reportedUnknown) this.emit('action-error', '设置核对结束：' + error.message); });
    this.configurationChange = pending;
    this.update({configurationChange:{status:'pending',operation:request.subtype,requestedAt:Date.now()}});
    try { await response; return await pending; }
    catch (error) {
      if (error.uncertain && this.configurationChange === pending && this.client === client && this.runtime.epoch === epoch) {
        reportedUnknown = true;
        this.update({configurationChange:{...this.runtime.configurationChange,status:'unknown',reason:error.message}});
      }
      throw error;
    }
  }

  async setModel(model) {
    await this.start();
    if (this.active || this.queue.length || this.activities.pending().length || [...this.tasks.values()].some(task => DELEGATED.has(task.type))
        || this.unreconciled || this.configurationChange || this.reconnectPending) {
      throw new Error('请等待当前任务和模型设置结束并核对提交状态后切换模型');
    }
    return this.changeConfiguration({ subtype: 'set_model', model }, () => {
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--model');
      if (index >= 0) args[index + 1] = model; else args.push('--model', model);
      this.options = { ...this.options, launchArgs: args };
      this.update({ actualModel: model });
    });
  }

  // Fast is Claude's equivalent of the Codex speed tier.  apply_flag_settings
  // merges it into the engine's flag-settings layer, which is exactly the layer
  // --settings populates, so the switch stays scoped to this session instead of
  // writing the user's settings files the way /fast and update_settings do.
  // Only the control response confirms it; a rejection is surfaced, never
  // reported as a successful switch.
  // Slash commands. Measured on Claude Code 2.1.269: the engine executes its own
  // commands when they arrive as ordinary user text and answers with a
  // local_command_source frame, no model call. So the Hub forwards them instead
  // of hand-mapping a short list, and only intercepts the three whose result it
  // also displays -- model, speed and working mode would otherwise drift out of
  // sync with the chips.
  async slash(text, options = {}) {
    const line = String(text).trim();
    const space = line.search(/\s/);
    const command = (space < 0 ? line : line.slice(0, space)).toLowerCase();
    const value = space < 0 ? '' : line.slice(space).trim();
    const done = output => ({ ok: true, sendStatus: 'ok', mode: 'native-command',
      commandOutput: String(output || ''), enterAttempts: 0, acknowledgementSource: BACKEND });
    if (command === '/plan' && (!value || value === 'off')) {
      const mode = value === 'off' ? 'default' : 'plan';
      const applied = await this.setPermissionMode(mode);
      return done('工作方式：' + (applied.permissionMode === 'plan' ? '计划（只讨论不改文件）' : '默认') + '。');
    }
    // 不带参数的 /model 在这里没有选择框（引擎的选择框是终端界面），也不交给引擎；卡片里由 Hub 的模型选择框处理。
    if (command === '/model' && this.options.structured === true) {
      const route = require('./slash-command-route');
      if (!value || route.invalidModelArg(value)) {
        throw Object.assign(protocolError(value ? `「${value}」不是模型名，没有切换模型` : '不带参数的 /model 请在卡片里用模型选择框', 'CLAUDE_MODEL_INVALID'), { notSent: true });
      }
      if (!this.modelChoiceAllowed(value, options)) {
        throw Object.assign(protocolError(`「${value}」不在这个会话可选的模型里，没有切换模型；请用户在卡片的模型选择框里选`, 'CLAUDE_MODEL_INVALID'), { notSent: true });
      }
    }
    if (command === '/model' && value) {
      await this.setModel(value);
      return done('模型已切换：' + value);
    }
    if (command === '/fast' && ['on', 'off'].includes(value)) {
      const applied = await this.setFastMode(value === 'on');
      return done('速度：' + (applied.fastMode ? 'Fast' : '标准') + (applied.warning ? ' · ' + applied.warning : ''));
    }
    // Everything else is the engine's own command. Wait for its result so the
    // composer reports the real output rather than "sent".
    const receipt = await this.submit(line, { ...options, localCommand: true });
    const record = this.records.get(receipt.clientSubmissionId);
    if (!record) throw new Error('命令提交记录缺失，执行结果无法确认');
    await record.ack;
    const deadline = Date.now() + (this.options.commandTimeoutMs || 120000);
    while (!TERMINAL.has(record.status) && Date.now() < deadline && !this.closed) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!TERMINAL.has(record.status)) {
      // Never claim an unconfirmed command succeeded; the card still shows it.
      return { ok: false, sendStatus: 'stuck', mode: 'native-command', enterAttempts: 0,
        message: '命令已发出，但引擎尚未返回结果；请看卡片或后台' };
    }
    if (record.status !== 'completed') {
      throw new Error('命令未完成：' + record.status);
    }
    return done(record.commandOutput || record.finalText || '命令已执行。');
  }

  // 非用户亲手输入（组队、群聊、自动投递）的「/model 名字」按这个会话的模型目录核对（窄审 P2）：
  // 用户本人在卡片里输入的已由界面核对并二次确认，这里放行。公司版线路（反代 / 网关 / 本机 CLI / API 账号 / 自有接口）
  // 只认本线路目录里的名字和 Claude 别名，目录读不到也不放行任意名字；订阅线路用引擎 initialize 报的模型表，
  // 引擎表拿不到才放行，完整 id（claude-…）引擎表里常不列，按名字形状放行。
  modelChoiceAllowed(value, options = {}) {
    if (options.channelSource === 'user') return true;
    const wanted = String(value || '').trim().toLowerCase();
    const names = list => (Array.isArray(list) ? list : []).map(item => typeof item === 'string' ? item
      : item?.value || item?.id || item?.model || '').filter(name => typeof name === 'string' && name).map(name => name.toLowerCase());
    // 本线路目录：null = 订阅线路（往下按引擎模型表）；数组 = 公司版线路（反代 / 网关 / 本机 CLI / API 账号 / 自有接口），
    // 只认目录里有的和 Claude 别名（别名由反代按线路映射，窄审 r2 N2）；目录读不到（空数组）时只认别名，不再放行任意名字。
    let raw = null;
    try { raw = typeof this.options.modelCatalog === 'function' ? this.options.modelCatalog() : null; } catch { raw = []; }
    if (Array.isArray(raw)) return CLAUDE_MODEL_ALIASES.has(wanted) || names(raw).includes(wanted);
    const engine = names(this.client?.initialization?.models);
    if (!engine.length) return true;
    if (engine.includes(wanted) || CLAUDE_MODEL_ALIASES.has(wanted)) return true;
    return /^claude-[a-z0-9.-]+(?:\[1m\])?$/.test(wanted);
  }

  // Thinking effort. The engine owns this as its own command, and answers an
  // unsupported level with an ordinary command message rather than an error --
  // so the reply is checked before the chip is allowed to move.
  async setEffort(level) {
    const normalized = String(level || '').trim().toLowerCase();
    if (!EFFORT_LEVELS.has(normalized)) throw new Error('思考档无效：' + level);
    const result = await this.slash('/effort ' + normalized);
    const output = String(result.commandOutput || '');
    if (!require('./claude-effort-confirm').effortConfirmed(output, normalized)) {
      throw new Error(output.trim().slice(0, 200) || '引擎未确认思考档切换');
    }
    this.noteEffort(normalized);
    return { effort: normalized, output };
  }

  // 引擎已确认的思考档：记进运行态，并让重连沿用（启动参数 --effort）。输入框里直接打的 /effort 也经这里。
  noteEffort(level) {
    const normalized = String(level || '').trim().toLowerCase();
    if (!EFFORT_LEVELS.has(normalized)) return;
    if (EFFORT_LAUNCH_LEVELS.has(normalized)) {
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--effort');
      if (index >= 0) args[index + 1] = normalized; else args.push('--effort', normalized);
      this.options = { ...this.options, launchArgs: args };
    }
    this.update({ effort: normalized });
  }

  // 按新档冷重启没切成：把下次启动用的权限档退回 mode（去掉所有权限档写法和放开标志，只留这一个）。
  // abort：在途握手或已连上的进程档位不对（例如迟到连上的完全放行进程），当场摘掉并结束它，
  // 运行态落「未连接」，下一句话按 mode 干净重连；过期握手在 _start 里被丢弃（审查 C3 r2 P1-1）。
  keepLaunchPermissionMode(mode, { abort = false } = {}) {
    if (!mode) return;
    const source = (this.options.launchArgs || []).map(String);
    const args = [];
    for (let i = 0; i < source.length; i++) {
      const arg = source[i];
      if (arg === '--permission-mode') { i++; continue; }
      if (arg.startsWith('--permission-mode=') || arg === '--dangerously-skip-permissions'
        || arg === '--allow-dangerously-skip-permissions') continue;
      args.push(arg);
    }
    args.push('--permission-mode', mode);
    this.options = { ...this.options, launchArgs: args };
    if (!abort) return;
    const old = this.client;
    this.client = null; this.ready = null; this.launchBypass = false;
    if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
    if (old) Promise.resolve().then(() => old.close()).catch(() => undefined);
    this.update({ connection: 'disconnected', state: 'idle', permissionMode: mode, bypassAvailable: false,
      reason: null, childPid: null });
  }

  // Codex exposes plan mode as a collaboration mode; Claude's equivalent is the
  // permission mode, which the engine accepts mid-session and echoes back. The
  // echoed value is what gets stored -- a requested mode is not a confirmed one.
  async setPermissionMode(mode) {
    await this.start();
    if (this.active || this.queue.length || this.configurationChange || this.reconnectPending || this.unreconciled) {
      throw new Error('请等当前任务结束并核对提交状态后再切换工作方式');
    }
    return this.changeConfiguration({ subtype: 'set_permission_mode', mode }, value => {
      const applied = value?.mode || mode;
      const args = [...(this.options.launchArgs || [])];
      const index = args.indexOf('--permission-mode');
      if (index >= 0) args[index + 1] = applied; else args.push('--permission-mode', applied);
      this.options = { ...this.options, launchArgs: args };
      this.update({ permissionMode: applied });
      return { permissionMode: applied };
    });
  }

  async setFastMode(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('速度设置无效');
    await this.start();
    if (this.active || this.queue.length || this.configurationChange || this.reconnectPending || this.unreconciled) {
      throw new Error('请等当前任务和配置切换结束并核对提交状态后再切换速度');
    }
    return this.changeConfiguration({ subtype: 'apply_flag_settings', settings: { fastMode: enabled } }, () => {
      // Durability is best effort and must not claim the engine failed: the
      // tier is already live.  A failed overlay write is reported as a warning
      // so the next relaunch is not silently different from what the UI shows.
      let overlayWarning = null;
      if (this.options.settingsFile) {
        try { require('./claude-native-launch').mergeClaudeSettingsFile(this.options.settingsFile, { fastMode: enabled }); }
        catch (error) { overlayWarning = '速度已生效，但重连后可能回到启动时的设置：' + error.message; }
      }
      this.options = { ...this.options, fastMode: enabled };
      this.update({ fastMode: enabled, fastModeBlocked: null });
      return { fastMode: enabled, ...(overlayWarning ? { warning: overlayWarning } : {}) };
    });
  }

  // Account quota, read from the engine rather than the status line (see
  // core/claude-native-usage.js). Returns null when this connection cannot
  // answer, so a caller falls back instead of publishing an invented figure.
  async readAccountUsage() {
    if (this.closed || this.runtime.connection !== 'connected' || !this.client) return null;
    const client = this.client;
    // skip_behaviors (structured sessions only; others keep the original payload): only the plan limits
    // are wanted; without it the engine rescans every transcript of the last seven days on each call.
    const response = await client.control(this.options.structured === true ? { subtype: 'get_usage', skip_behaviors: true } : { subtype: 'get_usage' });
    if (this.client !== client || this.closed) return null;
    return require('./claude-native-usage').claudeAccountUsageFromControl(response);
  }

  // The quota watchdog's wait rides on the runtime snapshot rather than a
  // channel of its own, so the composer reads "等额度恢复" from the same place
  // it reads every other state of this session (main/claude-quota-resume.js).
  setQuotaWait(wait) {
    if (this.closed) return;
    const current = this.runtime.quotaWait || null;
    if (JSON.stringify(current) === JSON.stringify(wait || null)) return;
    this.update({ quotaWait: wait || null });
  }

  historyPath() { return findNativeClaudeHistory(this.sessionId, this.options); }
  // 卡片显示用的历史（2026-11-30 换号卡顿）：见 claude-native-history.displayHistoryFile。只用于显示，historyPath 语义不变。
  displayHistoryPath() {
    let own = null;
    try { own = this.historyPath(); } catch { own = null; }
    const turnActive = ['starting', 'running', 'waiting'].includes(this.runtime?.state);
    return require('./claude-native-history').displayHistoryFile(own, this.options, this.sessionId, this, { turnActive });
  }

  async refreshContext() {
    const client = this.client;
    const epoch = this.runtime.epoch;
    const userMessageId = this.runtime.userMessageId;
    try {
      const usage = await client.control({ subtype: 'get_context_usage' });
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch || this.runtime.userMessageId !== userMessageId) return;
      if (![usage.totalTokens, usage.maxTokens, usage.percentage].every(Number.isFinite)
          || usage.totalTokens < 0 || usage.maxTokens <= 0) throw new Error('Claude 返回的上下文用量无效');
      this.emit('usage', usage);
      // 「上下文构成」浮层：分类明细 + 距自动压缩余量（精简后随 nativeRuntime 到界面）。
      try { this.update({ contextBreakdown: require('./claude-turn-details').compactContextUsage(usage) }); } catch {}
      return usage;
    } catch (error) {
      if (this.closed || this.client !== client || this.runtime.epoch !== epoch || this.runtime.userMessageId !== userMessageId) return;
      throw error;
    }
  }

  rename(title) {
    const result = renameNativeClaudeHistory(this.sessionId, title, this.options);
    this.options.historyTitle = result.status === 'deferred' ? title : null;
    return result;
  }

  recoveryRecords() {
    const submissions = [...this.records.values()].filter(record => !TERMINAL.has(record.status) && !record.reconciliation)
      .map(record => ({ submissionId: record.submissionId, userMessageId: record.userMessageId,
        promptFingerprint: record.fingerprint, text: record.text, content: record.content,
        commandName: record.commandName || null, status: record.status, accepted: record.accepted, epoch: this.runtime.epoch }));
    return submissions.concat(this.activities.pending().map(record => ({ activityId: record.userMessageId,
      userMessageId: record.userMessageId, promptFingerprint: digest(record.content || ''),
      nativeActivity: true, text: 'Claude 后台活动，原状态：' + record.status,
      status: record.status, epoch: this.runtime.epoch })));
  }

  async reconnect({ stopActive = false } = {}) {
    if (this.reconnectPending) throw new Error('Claude 正在重连');
    // A seat that never started has no connection to rebuild and no submission
    // to reconcile; going through the reconnect path would mark it unreconciled
    // and block its first dispatch.
    if (this.runtime.connection === 'unstarted') return this.runtime;
    this.reconnectPending = true;
    try { return await this._reconnect({ stopActive }); }
    finally { this.reconnectPending = false; }
  }

  async _reconnect({ stopActive = false } = {}) {
    if (this.reconnecting) throw new Error('Claude 正在重连');
    const priorClose = this.closePromise;
    if (priorClose) await priorClose;
    const busy = this.active || this.activities.live().length || this.tasks.size;
    if (stopActive && busy && !this.unreconciled) await this.interrupt();
    if (!stopActive && !this.unreconciled && busy) throw new Error('请先停止当前任务，再重连');
    this.reconnecting = true; this.recoveryReady = false;
    this.unreconciled = true;
    const old = this.client;
    try {
      // End only this owned writer before a new connection may send anything.
      if (old) await old.close();
      if (this.closePromise !== priorClose) throw protocolError('Claude session closed during reconnect', 'CLAUDE_CLOSED');
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      for (const record of this.records.values()) {
        clearTimeout(record.timer);
        if (!TERMINAL.has(record.status) && !record.reconciliation) {
          record.status = 'unknown';
          record.reject(protocolError('Claude 已重连；旧提交须核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN'));
        }
      }
      this.activities.recoverTasks(this.tasks.values(), this.runtime.epoch);
      // 已写进旧引擎、没等到回显的插话：上面按 records 统一记为待核对并 reject（它们都在 records 里），这里只清引用；
      for (const steered of this.steering) if (!TERMINAL.has(steered.status) && steered.status !== 'unknown') { steered.status = 'unknown'; steered.reject(protocolError('Claude 已重连；插话须核对，不会自动重发', 'CLAUDE_SUBMISSION_UNKNOWN')); }
      this.queue = []; this.active = null; this.steering = []; this.seen.clear(); this.tasks.clear();
      this.backgroundSince = 0; this.pendingWakeups?.clear?.();
      this.activities.reset();
      this.activities.settleUnknown();
      this.runtime = initialRuntime(this.sessionId, this.runtime);
      this.options = { ...this.options, restoredRuntime: null, fork: false,
        resumeSessionId: this.historyPath() ? this.sessionId : undefined };
      this.client = null; this.ready = null; this.closed = false; this.closePromise = null;
      if (this.backstage.closed) this.backstage = new (require('./claude-backstage').ClaudeBackstage)(this);
      this.unreconciled = this.recoveryRecords().length > 0;
      this.reconnecting = false;
      await this.start();
      this.recoveryReady = true;
      this.update({});
      return this.runtime;
    } catch (error) {
      this.reconnecting = false;
      this.update({ state: 'unknown', connection: 'disconnected', reason: error.message });
      throw error;
    }
  }

  // Only the explicit composer send calls this. Background/group dispatch keeps
  // its unknown-attempt gate; a quiet recovery never completes or replays it.
  prepareForNewPrompt() {
    if (this.promptRecovery) return this.promptRecovery;
    this.promptRecovery = this._prepareForNewPrompt().finally(() => { this.promptRecovery = null; });
    return this.promptRecovery;
  }

  async _prepareForNewPrompt() {
    if (this.closed) throw new Error('会话正在关闭，未发送');
    if (!this.unreconciled && this.runtime.connection !== 'disconnected') return;
    if (this.configurationChange) throw new Error('正在更新设置，请稍后发送');
    if (this.cancellation) throw new Error('正在停止，请等待结束后发送');
    // A timed-out input the live writer did record is still being worked on
    // (2026-09-24: 529 retries). Reconnecting here killed it mid-retry and the
    // engine resumed with "No response requested."; confirm it instead and let
    // the new prompt queue behind it.
    const late = this.lateAckRecovery;
    if (late?.client === this.client && late.record === this.active && this.runtime.connection === 'connected'
        && await this.confirmFromHistory(late.record) && !this.unreconciled) return;
    // reconnect waits for this owned writer to exit before resuming the UUID.
    await this.reconnect();
    await this.reconcileFromHistory({ source: 'hub' });
  }

  // 唯一的「拿原生历史核对上一轮」入口：连上时的自动核对、手点核对、发送前恢复都走它。
  //
  // 它只读 transcript，只登记 do-not-replay，既不重发旧消息，也不把旧任务改写成
  // 成功 —— 记录状态留在 unknown，reconciliation 里存下看到的证据字串
  // （received / not-found / history-missing）。
  //
  // 前置条件是这个 writer 刚由 start() 建立：start() 会先确认旧 writer 已退出
  // （CLAUDE_WRITER_ACTIVE）并抢到归属，所以此刻没有别的进程在追加这份历史，
  // 旧提交也不可能还在跑。
  //
  // 2026-09-24 以前，连上时的自动路径更严：找不到历史、或只剩后台活动时停下来
  // 等人点「核对上次任务」。那个按钮能做的也只是同样的登记，用户明确说这种提示
  // 很蠢、不要再弹，所以普通会话自动走完整语义。群聊 / 无人值守席位在 _start 里
  // 根本不自动核对，那里停下来防重复派工的关卡不变。
  async reconcileFromHistory({ source = 'hub' } = {}) {
    if (this.closed) throw new Error('会话正在关闭，未核对');
    if (this.configurationChange) throw new Error('正在更新设置，请稍后核对');
    // 停止还在期限内就等它确认；已经超时的那一条本身就是「结果待核对」，
    // 再用它去挡核对，就是用问题挡住问题唯一的出路。
    if (this.cancellation && !this.cancellation.unresolved) throw new Error('正在停止，请等待结束后核对');
    if (this.reconnecting || this.runtime.connection !== 'connected') throw new Error('连接尚未就绪，未核对');
    if (!this.unreconciled && !(this.recoveryRecords().length || this.cancellation)) {
      return { reconciled: 0, pending: 0, skipped: 0 };
    }
    const epoch = this.runtime.epoch;
    const records = this.recoveryRecords();
    if (!records.length) {
      // 没有待核对的记录（例如只剩一个持久化的「上一轮没结论」）就是没有东西要核对。
      this.recoveryReady = true;
      this.unreconciled = false;
      this.clearUnresolvedStop();
      this.update({ state: this.runtime.requests.length ? 'waiting' : 'idle', reason: null });
      return { reconciled: 0, pending: 0, skipped: 0 };
    }
    // 历史读不出来（文件被占用、损坏）也不锁死会话：结论照样是「不重发、不追认成功」，证据如实记成读取失败。
    let evidence;
    try { evidence = await require('./claude-recovery-history').inspect(this, records); }
    catch (error) {
      this.emit('diagnostic', { type: 'recovery-history-unreadable', message: error.message });
      evidence = new Map(records.map(r => [r.userMessageId, 'inspect-failed']));
    }
    if (this.closed || this.runtime.epoch !== epoch || this.runtime.connection !== 'connected') {
      throw new Error('恢复期间连接已变化，未核对；本次没有发送任何消息');
    }
    this.recoveryReady = true;
    // 核对就是这次没确认的停止的结论：不重发、也不追认成功。先解掉它，
    // 后面每一次 update 才能发布真实状态而不是继续念「停止结果待核对」。
    this.clearUnresolvedStop();
    for (const record of records) {
      const history = evidence.get(record.userMessageId) || 'no-user-message';
      this.reconcile({ ...record, resolution: 'do-not-replay' }, { source, history });
    }
    this.backstage.note('会话恢复', '旧任务结果保留原状；未重发旧消息，可以接收新消息。');
    return { reconciled: records.length, pending: this.recoveryRecords().length, skipped: 0 };
  }

  reconcile(identity, { source = 'user', history } = {}) {
    const record = identity.activityId ? this.activities.records.get(identity.activityId) : this.records.get(identity.submissionId);
    const fingerprint = record?.nativeActivity ? digest(record.content || '') : record?.fingerprint;
    if (!this.recoveryReady || this.runtime.connection !== 'connected' || this.reconnecting
        || !record || TERMINAL.has(record.status) || record.reconciliation
        || identity.epoch !== this.runtime.epoch || identity.userMessageId !== record.userMessageId
        || identity.promptFingerprint !== fingerprint || identity.resolution !== 'do-not-replay') {
      throw protocolError('核对信息已变化，请重新查看本条记录', 'CLAUDE_STALE_RECONCILIATION');
    }
    const reconciliation = { source, resolution: identity.resolution, at: Date.now(), epoch: identity.epoch,
      ...(history ? { history } : {}) };
    if (record.nativeActivity) {
      this.activities.save({ ...record, status: 'unknown', reconciliation });
      Object.assign(record, { status: 'unknown', reconciliation });
      this.unreconciled = this.recoveryRecords().length > 0;
      this.update({ state: this.unreconciled ? 'unknown' : 'idle', reason: this.unreconciled ? '还有旧活动需要核对' : null });
      return { ok: true, activityId: record.userMessageId, sendStatus: 'unknown' };
    }
    // Administrative acknowledgement never invents a successful engine result.
    this.lifecycle('submission-reconciled', record, { status: 'unknown', reconciliation }, () => {
      record.reconciliation = reconciliation;
      this.unreconciled = this.recoveryRecords().length > 0;
      this.update({ state: this.unreconciled ? 'unknown' : 'idle',
        reason: this.unreconciled ? '还有旧提交需要核对' : '已核对旧提交，不会自动重发', submission: null });
    });
    return this.receipt(record);
  }

  // conversation_reset 之后换绑到引擎的新会话 id：重连、兜底 resume 都用新 id；写权登记跟着换。
  // 旧 id 的历史仍在磁盘上，换绑只影响之后的写入。
  rebindSessionId(next, trigger = 'clear') {
    const from = this.sessionId;
    if (!UUID.test(next) || next === from) return;
    this.sessionId = next;
    this.resetPending = null;
    this.options = { ...this.options, resumeSessionId: next, fork: false };
    if (this.lease) {
      const old = this.lease;
      try {
        this.lease = ownership.claimThread(this.options, next, this.pid);
        ownership.releaseThread(old);
      } catch (error) { this.emit('action-error', '新会话 id 写权登记失败：' + error.message); }
    }
    this.update({ providerSessionId: next });
    this.backstage.note('会话已换新', `/${trigger} 后引擎换到新会话 ${next}（原 ${from}）`);
    this.emit('session-id-changed', { from, to: next, trigger });
  }

  close() {
    this.claudeTools?.dispose();
    if (this.closePromise) return this.closePromise;
    if (this.cancellation) { clearTimeout(this.cancellation.timer); this.cancellation=null; }
    this.lateSteer?.clear();
    this.closed = true;
    this.closePromise = Promise.resolve().then(async () => {
      for (const record of this.records.values()) {
        clearTimeout(record.timer);
        if (record.status === 'queued' || record.status === 'submitting') record.reject(protocolError('Claude session closed', 'CLAUDE_CLOSED'));
      }
      if (this.client) await this.client.close();
      if (!this._backstageDetached) this.backstage.close();
      if (this.lease) { ownership.releaseThread(this.lease); this.lease = null; }
      // A shutdown waiter may attach after the child already crashed (or
      // before startup). Do not wait for another impossible OS exit event.
      // This is resource closure only; unknown submissions retain their state.
      this.emit('exit', { exitCode: 0, expected: true });
    });
    return this.closePromise;
  }
}

module.exports = { ClaudeNativeSession, BACKEND, contentBlocks, digest };
