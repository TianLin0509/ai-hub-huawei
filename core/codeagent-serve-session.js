'use strict';
// CodeAgent ACP 试点会话（2026-11-22）：卡片走共享 serve，点「后台」才把真实终端接到同一会话。
// 卡片、历史、权限、提问沿用 AcpSession；这里只多三件事：管理按需终端、serve 故障自动恢复、连续失败时请 Hub 改回 PTY。
const { AcpSession, unknownSubmissionIds, ownsSubmission, archiveUnknown } = require('./acp-session');
const { SILENCE_MS, lastResumeAt, timerResumeAt, INTERRUPTED, isTurnNotice } = require('./session-warning');
const { CodeAgentServeClient, canonicalDir, locateCodeAgentTranscript, createTranscriptTurnReader, transcriptTurnOutcome,
  TOOL_WAIT_DEFAULT_MS, TOOL_WAIT_GRACE_MS, TOOL_WAIT_MAX_MS } = require('./codeagent-serve-client');
const fs = require('node:fs');
const path = require('node:path');
const serveFallback = require('./codeagent-serve-fallback');
const outcomes = require('./codeagent-command-outcome');
const { normalizeLiteParity } = require('./codeagent-lite-parity');
const liteCommands = require('./codeagent-lite-commands');
// 补轮次时读会话记录尾部多少字节（够覆盖断流、休眠期间的几轮；长会话不整份读）。
const BACKFILL_TAIL_BYTES = 4 * 1024 * 1024;
const BACKFILL_IDLE_DELAY_MS = 800;
const TERMINAL_READY_MAX_MS = 20_000; // 新开的终端等输入框出现的上限
const TERMINAL_REUSED_BOX_MS = 3000; // 已开了一阵的终端：没有输入框多半是停在别的界面，不久等；刚开的按上限等
const TERMINAL_ENTER_DELAY_MS = 150;
const TERMINAL_TYPE_WAIT_MS = 1200; // 打完命令等输入框里出现它；没出现就重打，每次多等一倍
const TERMINAL_TYPE_MAX_MS = 20_000;
const TERMINAL_SUBMIT_WAIT_MS = 8000; // 回车后命令还留在输入框里，最多等这么久再说没提交
const TERMINAL_USER_TYPING_MS = 5000;
const TERMINAL_USER_TYPING = '你正在后台终端里输入，命令没有执行；处理完再发一次';
const TERMINAL_DRAFT = '终端里有没发出的内容，先处理再试';
// 斜杠命令代输入到后台终端的总时限：含等 serve 连上、开终端、等界面画完（#139 遗留 P2-2）。
const TERMINAL_COMMAND_MAX_MS = 2 * 60 * 1000;
const UNDO_CONFIRM_MS = 60_000;
const SERVE_IDLE_WAIT_MS = 10 * 60_000;

// 卡片绝不整轮沉默（Lite 体验补齐 silenceHint）：15 秒没有可见内容显示「正在工作 · 最近一步 + 计时」，
// 3 分钟没有进度才提示「可能卡住」。只在跨过门槛、或最近一步变了时刷新一次状态，不逐秒推界面。
const WORKING_HINT_MS = 15_000;
const STUCK_HINT_MS = SILENCE_MS;
const WATCH_TICK_MS = 2000;
// 有工具在跑（如 TaskOutput 阻塞等后台任务、长命令）时 serve 不发事件，这不是卡住（2026-12-07 黄区：TaskOutput 一次阻塞 3–13 分钟）。
// 工具时限加 1 分钟宽限。未声明时限时按连接状态区分正常执行和断线核对，见 runningTool。
// 这一轮被中途停下、serve 却只报了空闲（后台终端里按停止、别处中断）：不按「答完」收尾，写明是停下的。
const INTERRUPTED_TEXT = '这一轮被中途停止了。';
const INTERRUPTED_IN_TERMINAL = '这一轮在后台终端里被停止了。';
const INTERRUPT_SCAN_BYTES = 512 * 1024;
// Hub 重启后上次没结束的一轮：serve 随 Hub 一起结束，后台不会再跑它；会话记录里有终态就照记录收尾，没有就按中断收尾。
const RESUME_INTERRUPTED = 'Hub 关闭时这一轮还没答完，后台服务已随 Hub 结束；已停在这里，可以直接继续发送。';
const SERVE_EXIT_INTERRUPTED = 'CodeAgent 后台服务中途退出，这一轮停在这里（没有自动重发）；已重新接上，可以直接继续发送。';
const SERVE_EXIT_NOT_DELIVERED = '消息没有送到成员（后台进程中断），可以重发';
// 负责人 #946 底线：serve 退出后接回、或这一轮事件流断过又重订，按会话记录核对不上本轮回答时的说法（不把拿不准的正文当成本轮回答）。
const ANSWER_UNVERIFIED = '没取到这一轮的回答（后台重启或断线后，会话记录里核对不上这一轮的回答），可以重发或提取';
// 会话记录落盘可能比 serve 报空闲晚几百毫秒（Windows）：核对时在这段时间内反复读，读到了再定（负责人 #970）。
const ANSWER_CHECK_WINDOW_MS = 2000;
const ANSWER_CHECK_POLL_MS = 100;
// 核对时从发出前记下的会话记录长度（transcriptBase）起读整段；单轮超过这么大才退回读末尾（复核 9d3f92e95 P1-3）。
const ANSWER_CHECK_MAX_BYTES = 32 * 1024 * 1024;
const RESUME_TAIL_BYTES = 4 * 1024 * 1024;
const GROUP_RECOVERY_RECORD_IDLE_MS = 30_000;
const GROUP_RECOVERY_RECORD_WATCH_RETRY_MS = 250;
// 记录里最后一条回答后面只剩「答完」标记（待确认）：隔这么久再核对一次，记录没变才收尾（与按记录跟进的核对周期一致）。
const GROUP_RECOVERY_TENTATIVE_MS = 5000;
// 守卫成员事件流断开、serve 已连不上时，等宿主报「进程已退出」的上限；等不到就照守卫规则改回终端。
const SERVE_EXIT_WAIT_MS = 5000;
// 守卫成员断开确认交棒给重连后，新消息等重连落定的上限（起新 serve 通常十几秒内）。
const GUARD_DISCONNECT_SEND_WAIT_MS = 60_000;
const NO_TRANSCRIPT_EVIDENCE = { userMatched: false, outcome: null };

async function readResumeTranscript(file) {
  if (!file) return null;
  try {
    const handle = await fs.promises.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const base = Math.max(0, size - RESUME_TAIL_BYTES);
      const data = Buffer.alloc(size - base);
      const { bytesRead } = await handle.read(data, 0, data.length, base);
      return { file, base, data: data.subarray(0, bytesRead) };
    } finally { await handle.close(); }
  } catch { return null; }
}

async function* readResumeLines(file, start) {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size: end } = await handle.stat();
    let fragments = [];
    for (let at = start; at < end;) {
      const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, end - at));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
      if (!bytesRead) break;
      at += bytesRead;
      const bytes = chunk.subarray(0, bytesRead);
      let from = 0;
      for (let newline; (newline = bytes.indexOf(10, from)) !== -1; from = newline + 1) {
        const fragment = bytes.subarray(from, newline);
        if (fragments.length) {
          fragments.push(fragment);
          yield Buffer.concat(fragments).toString('utf8');
          fragments = [];
        } else yield fragment.toString('utf8');
      }
      if (from < bytes.length) fragments.push(bytes.subarray(from));
    }
    if (fragments.length) yield Buffer.concat(fragments).toString('utf8');
  } finally { await handle.close(); }
}

// 恢复与离线读取只要终态：记录里这一轮还在进行（running）时当作还没有结果，照原来的「等记录安静」处理。
async function resumeTranscriptEvidence(tail, turn) {
  const evidence = await readTranscriptEvidence(tail, turn);
  return evidence.outcome?.status === 'running' ? { ...evidence, outcome: null } : evidence;
}

async function readTranscriptEvidence(tail, turn) {
  if (!tail) return NO_TRANSCRIPT_EVIDENCE;
  const user = turn.items?.find(item => item.type === 'userMessage');
  const promptText = (user?.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
  const { data, base } = tail;
  // 非群聊轮次完全照 main：整段尾部按提问正文认（promptTurnOutcome），不走群聊按身份认的读取器（审查 P0-3）。
  if (!turn.requireTranscriptIdentity) {
    const lines = data.toString('utf8').split(/\r?\n/);
    if (base > 0) lines.shift();
    const outcome = transcriptTurnOutcome(lines, { startedAt: turn.hubStartedAt || 0, promptText });
    return { userMatched: false, outcome, nextUser: false };
  }
  const verifiedBase = Number.isSafeInteger(turn.transcriptBase)
    && turn.transcriptBase >= base && turn.transcriptBase <= base + data.length;
  const lines = data.subarray(verifiedBase ? turn.transcriptBase - base : 0).toString('utf8').split(/\r?\n/);
  if (!verifiedBase && base) lines.shift();
  const identity = { ...turn, startedAt: turn.hubStartedAt || 0, promptText, verifiedBase, uuidOnly: turn.requireTranscriptIdentity === true };
  const reader = createTranscriptTurnReader(identity);
  for (const line of lines) reader.addLine(line);
  const evidence = reader.read();
  if (evidence.userMatched || !base || verifiedBase || !turn.requireTranscriptIdentity || !turn.userMessageIds?.length) return evidence;
  // A later question or a large tool record can push this exact user UUID out of the tail.
  // Only a bound ID can authorize looking beyond the tail, never a prompt text match.
  const start = Number.isSafeInteger(turn.transcriptBase) && turn.transcriptBase >= 0 && turn.transcriptBase < base
    ? turn.transcriptBase : 0;
  try {
    const fullReader = createTranscriptTurnReader(identity);
    for await (const line of readResumeLines(tail.file, start)) fullReader.addLine(line);
    return fullReader.read();
  } catch { return evidence; }
}

// CodeAgent 会话记录（jsonl）→ ACP 回放日志（user_message_chunk / agent_message_chunk），交给 importReplayTurns 补卡片缺的尾部轮次。
// 只认真提问（不是工具结果、不是系统注入）和 assistant 的文字；最后一轮还没有结束标记（stop_reason）的不要（还在答，交给接管）。
function transcriptReplayLog(lines) {
  const { isSyntheticUserEntry, textFromContent, splitHubEnvelopes } = require('./synthetic-user-filter');
  const turns = [];
  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const message = row?.message;
    if (!message || (row.type !== 'user' && row.type !== 'assistant')) continue;
    // 子任务（子 Agent）的记录不进主卡片（R21 P1-1）。
    if (row.isSidechain === true) continue;
    if (row.type === 'user') {
      const content = message.content;
      // 工具结果：这一轮还在继续（之后还有回答），不算结束。
      if (Array.isArray(content) && content.some(part => part?.type === 'tool_result')) { if (turns.length) turns.at(-1).ended = false; continue; }
      // Hub 给提问加的包装（规则、附件块）拆掉再比，和卡片里记的原文一致（R21 P1-2）。
      const text = splitHubEnvelopes(textFromContent(content)).text.trim();
      // Stop hook 拦下了结束、要它接着答：上一条回答的结束标记作废，等新的终态（R22 P1-1）。
      if (/^Stop hook feedback/i.test(text)) { if (turns.length) turns.at(-1).ended = false; continue; }
      if (!text || isSyntheticUserEntry(row, text)) continue;
      turns.push({ id: row.uuid || '', user: text, answers: [], ended: false });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    const parts = Array.isArray(message.content) ? message.content : [{ type: 'text', text: textFromContent(message.content) }];
    const text = parts.filter(part => part?.type === 'text' && part.text).map(part => part.text).join('');
    if (text) turn.answers.push({ id: message.id || row.uuid || '', text });
    // 只有真正答完（不是停下来调工具）才算这一轮结束（R21 P1-1）。
    if (message.stop_reason) turn.ended = message.stop_reason !== 'tool_use';
  }
  const log = [];
  // 记录里最后一轮还没结束（后台还在跑）：补完已结束的，也不能拿来当「后台已空闲」的证据（R22 P1-5）。
  log.tailOpen = !!turns.length && !turns.at(-1).ended;
  for (const turn of turns) {
    if (!turn.ended) continue;
    log.push({ sessionUpdate: 'user_message_chunk', messageId: turn.id || undefined, content: { type: 'text', text: turn.user } });
    for (const answer of turn.answers) log.push({ sessionUpdate: 'agent_message_chunk', messageId: answer.id || undefined, content: { type: 'text', text: answer.text } });
  }
  return log;
}
async function readStoredCodeAgentOutcome({ configDir, cwd, sessionId, turn }) {
  if (!turn.requireTranscriptIdentity) return null;
  const tail = await readResumeTranscript(locateCodeAgentTranscript(configDir, canonicalDir(cwd), sessionId));
  const { outcome } = await resumeTranscriptEvidence(tail, turn);
  // 离线读取只补「答完 / 报错」：中断照旧用已存的恢复结果（保留 recoveryReason），不拿记录覆盖。
  if (!outcome || !['completed', 'failed'].includes(outcome.status)) return null;
  return { status: outcome.status, answerText: outcome.answerText, text: outcome.blocks?.join('\n\n'), error: outcome.error };
}

const TERMINAL_KEEP_MS = 3 * 60_000;
const WELINK_LIST_RETRY_MS = 15_000; // /welink 前补读一次命令清单，最多等这么久
const SERVE_HANDOVER = 'SERVE_FALLBACK_HANDOVER';
function serveHandoverError(reason, cause) {
  return Object.assign(new Error('卡片模式暂不可用，正在改用终端方式，本条消息未发送' + (reason ? `（${reason}）` : '')),
    { code: SERVE_HANDOVER, notSent: true, ...(cause ? { cause } : {}) });
} // 回到卡片后终端再留 3 分钟，来回看不用反复等连接。
const RECOVER_DELAY_MS = 1200;
const RECOVER_WINDOW_MS = 5 * 60_000;
const RECOVER_MAX = 3;
// 事件流断开后自动接上时给用户看的一行（2026-11-27 改：旧文案「已重新订阅事件流，等待服务端终态确认」被当成出错、没答上）。
// Shown after the event stream reconnects by itself; cleared again once the turn ends.
// 文案与「告知 / 报错」判别统一在 core/native-action-notice.js（2026-12-07：告知类不再显示成「出错了」）。
const { WELINK_KEPT_NOTICE, PERMISSION_EXPIRED_NOTICE, RECONNECTED_NOTICE, thinkingRejectedNotice, remoteReconnectingNotice } = require('./native-action-notice');

// 后台忙标记最长安静多久仍算忙（#139 审查 P1）。
const BACKGROUND_BUSY_MAX_QUIET_MS = 30 * 60 * 1000;

// 恢复时按会话记录补齐本轮正文（就地改 items）：已有的不动，缺的加在后面。
function fillAnswerFromRecord(items, blocks, { identity, idPrefix, now }) {
  const messages = list => list.filter(item => item.type === 'agentMessage');
  const finalItems = messages(items.slice(items.findLastIndex(item => item.type === 'acpTool') + 1));
  // 非群聊照 main：卡片上任何位置已有这段正文就不再补（审查 P0-3）。
  const have = identity ? '' : messages(items).map(item => item.text || '').join('\n\n');
  // Hub 被强杀时，只有整轮最后一条正文可能只存了前半截：对得上就补成全文，免得「半截」和「全文」各显示一遍。
  // 它若等于记录里完整的一段，就是已存好的独立正文，不动；后面还有工具卡或思考块的也不动。
  const last = items.at(-1), lastText = last?.type === 'agentMessage' && !last.hubFailureNotice ? (last.text || '').trim() : '';
  let cut = lastText && !blocks.some(text => text.trim() === lastText) ? last : null;
  blocks.forEach((text, index) => {
    if (identity ? finalItems[index]?.text.trim() === text.trim() : have.includes(text.trim())) return;
    if (cut && text.trim().startsWith(lastText)) { items[items.indexOf(cut)] = { ...cut, text }; cut = null; return; }
    items.push({ id: idPrefix + index, type: 'agentMessage', text, hubStartedAt: now });
  });
}

const REMOTE_TERMINAL_NOTICE = '这段对话保存在远程服务器上，本机打不开它的后台终端。请在卡片里继续。';
class CodeAgentServeSession extends AcpSession {
  // serve 每轮报缓存与思考 token（卡片统计行用）；其他 ACP 会话（DSH 等）的用量照旧只记输入输出。
  get reportsTokenDetails() { return true; }
  // 会议会话保留原有空标识。所有卡片都由 serve 实际接收图片，不按主模型名预判。
  get imageModel() { return this.options?.meetingLane ? '' : this.currentModel; }
  constructor(options) {
    super(options);
    // serve 断线后会自己重连并核对这一轮（recover），不按「后端已退出」直接收尾。
    this.finalizeOnDisconnect = false;
    this.host = options.host;
    // 远程会话（SSH 试点）：ssh 断开后自动重连成功，远端 serve 是新进程——按「serve 已退出」同一条路重新接上原对话。
    if (this.host?.remote) {
      // 重连期间卡片上显示「正在重连（第 N 次）」；接上或进终态时收起这一行。
      this.remoteReconnectNotice = '';
      const clearReconnectNotice = () => {
        if (this.remoteReconnectNotice) this.emit('action-error-cleared', this.remoteReconnectNotice);
        this.remoteReconnectNotice = '';
      };
      this.onRemoteReconnecting = ({ attempt, max, delayMs } = {}) => {
        if (this.closed) return;
        clearReconnectNotice();
        this.remoteReconnectNotice = remoteReconnectingNotice({ attempt, max, delayMs });
        this.emit('action-error', this.remoteReconnectNotice);
      };
      this.onRemoteReconnected = () => { clearReconnectNotice(); this.remoteServeReplaced = true; if (!this.closed) this.client?.fail?.(new Error('远程连接已自动重连，原 serve 已退出')); };
      this.onRemoteGaveUp = () => clearReconnectNotice();
      this.host.on?.('reconnecting', this.onRemoteReconnecting);
      this.host.on?.('reconnected', this.onRemoteReconnected);
      this.host.on?.('exit', this.onRemoteGaveUp);
    }
    this.terminal = null;
    this.terminalStarting = null;
    this.terminalTimer = null;
    this.terminalLaunchConfig = null;
    this.modelSwitchInFlight = new Set();
    this.detachSeq = 0;
    this.cols = 120;
    this.rows = 30;
    this.failures = [];
    // 本轮期间因断线、结果不明弹出的提示；轮次一结束（不论从事件流还是会话记录拿到终态）就收起，不留「没答完」的假象。
    this.turnNotices = new Set();
    this.liteParity = normalizeLiteParity(options.liteParity);
    // 开关随状态一起给界面（Esc 停止、排队序号等界面侧的退路也读这里）。
    this.runtime = { ...this.runtime, liteParity: this.liteParity };
    // 首卡照常预热。后续个人新卡只预热后台，直到发送或实际使用会话功能才建立工具会话。
    // prefetchProvider 只对可切档的独立卡片开启。恢复、远程和有守卫的卡片仍立即连接。
    if (options.prepareOnInput && options.prefetchProvider && options.host?.refs > 1 && !options.host.remote &&
        !options.resumeId && !options.restoredRuntime && !options.permissionGate) {
      Object.assign(this.runtime, { state: 'idle', connection: 'unstarted', lazyStart: true, connectingSince: 0,
        reason: '开始输入后准备 CodeAgent，也可以直接发送' });
    }
    this.liteActivity = { eventAt: 0, visibleAt: 0, step: '' };
    // 思考强度（Lite 体验补齐 effort）：启动中心选的档位按 thinking_config 预算随每条消息传给 serve；没选过就不传，沿用 serve 默认。
    this.effort = this.liteParity?.effort && liteCommands.EFFORTS.includes(options.effort) ? options.effort : null;
    // 接回时后台报了别的编号、但证明不了是同一段对话（core/codeagent-serve-client.js _load 拒绑）：接上后在卡片原处亮「卡片没跟上后台」。
    this.on('bound', () => {
      // 接回会话（休眠唤醒、Hub 重启、重连）后：卡片缺的、后台已答完的尾部轮次按记录补上（断流复现 d）。
      if (this.options.resumeId || this.saved?.sessionId) setImmediate(() => this.backfillTranscriptTurns('load'));
      const miss = this.client?.identityMismatch;
      if (miss && this.client.sessionId === miss.requested) this.setCardBehind(miss);
    });
    this.options.clientFactory = () => {
      // 原后台可能已经空闲退出。首次发送、直接使用会话功能和重连都走同一个工厂。
      if (!this.host && options.acquireSharedHost) {
        if (this.closed) throw new Error('会话已关闭');
        this.host = options.host = options.acquireSharedHost();
      }
      const explicitId = this.options.resumeId, savedId = this.saved?.sessionId;
      // 和 AcpSession 的会话归属校验保持一致。身份冲突时不做任何会话预读。
      const resumeId = explicitId && savedId && explicitId !== savedId
        ? null : explicitId || (this.freshStart ? null : savedId);
      const client = new CodeAgentServeClient({ host: this.host, cwd: options.cwd, model: options.model || '', provider: options.provider || '',
        resumeId, prefetchProvider: options.prefetchProvider === true && !explicitId,
        permissionMode: options.permissionMode, title: options.title, systemPrompt: options.systemPrompt || '', liteParity: this.liteParity,
        guardChildren: typeof options.permissionGate === 'function' ? (options.guardChildrenScope === 'tracked' ? 'tracked' : true) : false,
        childQuestions: !!options.noChoiceReason && typeof options.permissionGate !== 'function',
        dropImagesOnReject: true, meetingLane: !!options.meetingLane });
      if (typeof options.identityTaken === 'function') client.identityTaken = options.identityTaken;
      if (this.runtime.background || this.runtime.scheduledWakeup || this.runtime.sessionCrons) {
        this.publishLite({ background: null, scheduledWakeup: null, sessionCrons: null });
      }
      this.applyEffort(client);
      client.personalCard = !!options.acquireSharedHost && !options.permissionGate && !this.host?.remote;
      client.canCheckReceipt = () => this.client === client && !!this.active && !this.closed &&
        !this.active.transportCut && !this.active.cancelling && !this.active.accepted &&
        this.runtime.submission?.status !== 'unknown' && !this.terminal && !this.terminalStarting;
      client.on('receipt-check', (message, queued = false) => {
        if (this.client === client && this.active && !this.closed) this.publishLite({ receiptProgress: message || null, receiptQueued: queued });
      });
      // 模型不支持思考、serve 拒收思考参数时已去掉重发：告诉用户一声（本轮结束自动收起）。
      client.on('thinking-rejected', ({ model } = {}) => { if (this.client === client) this.notice(thinkingRejectedNotice(model)); });
      // 会议会话附图被拒、已去图重发：卡片上说一声，会议页按 imagesDroppedAt 在状态行写「这一轮截图没能附上」。
      // 新建会话时按清单改正了线路（#2998）：成对写回档案，按自动处理、不记成用户选择，卡片不再显示旧线路名。
      client.on('route-corrected', ({ model, provider } = {}) => {
        if (this.client !== client || !model || !provider) return;
        this.options.provider = provider;
        this.emit('model-changed', { model, provider, providerLabel: '', displayName: model, auto: true });
      });
      client.on('images-rejected', () => {
        if (this.client !== client) return;
        this.imagesDroppedAt = Date.now();
        this.notice(options.meetingLane ? '这一轮截图没能附上，已按文字发送' : 'CodeAgent 拒收了图片，本轮只发送了文字');
      });
      client.on('activity', ({ visible, step } = {}) => {
        if (this.client !== client || !this.active || this.closed) return;
        const now = Date.now();
        this.liteActivity.eventAt = now;
        if (visible) this.liteActivity.visibleAt = now;
        if (step) this.liteActivity.step = String(step).slice(0, 160);
        if (visible || step) this.noteProgress();
        if (this.runtime.liteWatch?.phase === 'stuck') this.publishLite({ liteWatch: null });
      });
      client.on('turn-busy', () => {
        const now = Date.now();
        if (this.client === client && this.runtime.scheduledWakeup && Number(this.runtime.scheduledWakeup.at) <= now) {
          this.publishLite({ scheduledWakeup: null });
        }
        if (this.client === client && Array.isArray(this.runtime.sessionCrons) && this.runtime.sessionCrons.length) {
          const live = this.runtime.sessionCrons.filter(c => c && !(c.recurring === false && Number(c.expiresAt) > 0 && now > Number(c.expiresAt)));
          if (live.length !== this.runtime.sessionCrons.length) {
            this.publishLite({ sessionCrons: live.length ? live : null });
          }
        }
        if (this.client === client && this.runtime.receiptProgress) this.publishLite({ receiptProgress: null, receiptQueued: false });
        if (this.client !== client || !this.active || this.closed || !this.liteParity.activityTimeout) return;
        try { this.noteProgress(); this.acknowledge(); } catch (error) { this.emit('action-error', error.message); }
      });
      client.on('prompt-accepted', () => {
        if (this.client !== client || !this.active || this.closed || !this.notePromptDelivered()) return;
        try { this.persist({ onlyTurn: this.active.turnId }); }
        catch (error) { this.emit('action-error', '群聊送达回执保存失败：' + error.message); }
      });
      client.on('subtasks', list => { if (this.client === client) this.publishLite({ liteSubtasks: liteSubtasksView(list) }); });
      client.on('background-tasks', list => {
        if (this.client !== client) return;
        const tasks = require('./session-activity').wakingTasks(list || []).map(t => ({ ...t }));
        const since = tasks.reduce((min, t) => (Number(t.startedAt) > 0 && (!min || Number(t.startedAt) < min) ? Number(t.startedAt) : min), 0) || Date.now();
        this.publishLite({ background: tasks.length ? { since, tasks: tasks.slice(0, 8) } : null });
      });
      client.on('scheduled-wakeup', wake => { if (this.client === client) this.publishLite({ scheduledWakeup: wake ? { ...wake } : null }); });
      client.on('session-crons', crons => { if (this.client === client) this.publishLite({ sessionCrons: Array.isArray(crons) && crons.length ? crons.slice(0, 20).map(c => ({ ...c })) : null }); });
      // 卡片成员守卫的安全网（core/member-card-gate.js）：受守卫的工具没经过权限请求就开始执行了。
      if (typeof this.options.permissionGate === 'function') {
        client.on('tool-finished', info => { if (this.client === client) void this.auditUngatedTool(info); });
      }
      client.on('external-user-message', id => {
        const record = this.groupRecoveryRecord;
        if (this.client === client && record && !this.history.get(record.turnId)?.userMessageIds?.includes(id)) {
          record.stop.abort('external-prompt');
        }
      });
      client.on('external-prompt', text => {
        this._send(text, { externalPrompt: true }).catch(error => {
          client.cancelAdopt(text);
          this.emit('action-error', '终端里发的消息未同步到卡片：' + error.message);
        });
      });
      client.on('request-resolved', requestId => this.resolveElsewhere(requestId));
      client.on('permission-timeout', callId => {
        if (this.client !== client || !this.active || this.closed) return;
        for (const request of this.runtime.requests) {
          if (request.params?.toolCall?.toolCallId === callId && request.params.turnId === this.active.turnId
            && String(request.id).startsWith('permission:')) this.expirePermission(request.id);
        }
      });
      // 断线后证实这一轮还活着（重订后的事件流又来了本轮事件，或会话记录里这一轮还在进行）：状态行写一句「已自动接上」，不弹报错。
      client.on('turn-alive', ({ source } = {}) => {
        if (this.client !== client || !this.active || this.closed) return;
        this.serveTrace('turn-alive', { source });
        this.liteActivity.eventAt = Date.now();
        this.publishLite({ liteWatch: null });
        this.noteProgress();
        // 已判结果不明：不再挂「已自动接上」，免得和「结果待核对」并排（等终态来了一起收起）。
        if (this.runtime.submission?.status === 'unknown') return;
        // 实时内容又来了：「正在等 X」改按卡片上的工具算，不再沿用会话记录里看到的旧工具。
        if (source === 'events') this.liteActivity.transcriptTool = null;
        // tool = 会话记录里有工具还在时限内跑着（不是新内容）：沿用当前说法；transcript = 断线后记录又长了；events = 事件流又通了。
        const state = source === 'transcript' ? 'transcript' : source === 'tool' ? (this.runtime.liteLink?.state || 'reconnected') : 'reconnected';
        this.publishLite({ liteLink: { state, since: this.runtime.liteLink?.since || Date.now() } });
      });
      // 事件流断开后一直没再送来本轮内容，按 CodeAgent 会话记录跟进：有新记录算有动静，最近在跑的工具给「正在等 X」提示用。
      client.on('transcript-progress', ({ tool, progressed } = {}) => {
        if (this.client !== client || !this.active || this.closed) return;
        const now = Date.now();
        if (progressed) {
          this.liteActivity.eventAt = now; this.liteActivity.visibleAt = now;
          this.noteProgress();
          if (this.runtime.liteWatch) this.publishLite({ liteWatch: null });
        }
        this.liteActivity.transcriptTool = tool && tool.startedAt ? tool : null;
        if (tool?.name) this.liteActivity.step = tool.name;
        if (this.runtime.liteLink?.state !== 'transcript' && this.runtime.submission?.status !== 'unknown') {
          this.serveTrace('follow-transcript', { tool: tool?.name || '' });
          this.publishLite({ liteLink: { state: 'transcript', since: this.runtime.liteLink?.since || now } });
        }
      });
      // 这一轮是按 CodeAgent 会话记录收尾的：收尾时不再倒序重扫记录改判（见 finish）。
      client.on('transcript-settled', () => { if (this.client === client && this.active) this.transcriptSettled = this.active; });
      client.on('turn-unknown', (message, source) => {
        if (this.client !== client || !this.active || this.closed) return;
        this.serveTrace('turn-unknown', { message: String(message || '').slice(0, 80) });
        // 已判结果不明：收起「已自动接上 / 按会话记录同步」，免得和「结果待核对」并排矛盾（审查 r2）。
        this.publishLite({ liteLink: null, liteWatch: null, receiptProgress: null, receiptQueued: false, ...(source === 'receipt'
          ? { state: 'unknown', reason: message, receiptTurn: { id: this.active.turnId, epoch: this.runtime.epoch } } : {}) });
        try {
          clearTimeout(this.active.timer);
          this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: message } });
          this.active.reject(new Error(message));
          this.promptQueue.hold(message);
          this.persist();
        } catch (error) { client.fail(error); this.emit('action-error', error.message); }
        this.notice(message);
        this.emit('group-recovery');
      });
      client.on('trace', (event, detail) => { if (this.client === client) this.serveTrace(event, detail); });
      // 卡片没跟上后台（#3050/#2912）：客户端核实后台把这段对话续成了新编号 → 改绑并落盘（Hub 存的对话号随 'bound' 更新）；
      // 核实不了 → 卡片原处提示「卡片没跟上后台」，用户点「重新接上」（rejoinBackstage）只重连这一个会话。
      client.on('identity-rebind', ({ to }) => {
        if (this.client !== client || this.closed || !to) return;
        this.threadId = to;
        if (this.options.resumeId) this.options.resumeId = to;
        // 运行状态里的会话号一起换（R19 P1-1）：之后新号的审批、完成事件才进得了状态机；当前轮次、提交记录、待答请求原样保留。
        this.runtime = { ...this.runtime, threadId: to, revision: (this.runtime.revision || 0) + 1 };
        this.emit('state', this.runtime);
        this.setCardBehind(null);
        // 开着或保温中的后台终端还连着旧号：没在忙就关掉，下次点「后台」按新号开（复审 P1-4）。
        if (this.terminal && !this.terminalKeepBusy()) { try { this.closeTerminal(); } catch { /* 关不掉下次按配置比对重开 */ } }
        this.persist({ metadataOnly: true });
        this.emit('bound', { threadId: to, model: this.currentModel, configOptions: this.liteParity?.effort ? liteCommands.effortConfigOptions(this.effort) : [] });
      });
      client.on('identity-behind', info => { if (this.client === client && !this.closed) this.setCardBehind(info); });
      // 后台这一轮在卡片空闲时结束（没被卡片接管，比如开头落在断流空档里，断流复现 c2）：稍等记录落盘，再按记录补。
      client.on('unowned-idle', () => {
        if (this.client !== client || this.closed) return;
        clearTimeout(this.backfillTimer);
        this.backfillTimer = setTimeout(() => { if (this.client === client) this.backfillTranscriptTurns('unowned-idle'); }, BACKFILL_IDLE_DELAY_MS);
        this.backfillTimer.unref?.();
      });
      client.on('transcript-binding', binding => {
        if (this.client !== client || !this.active || this.closed) return;
        const turn = this.history.get(this.active.turnId);
        if (!turn?.requireTranscriptIdentity) return;
        Object.assign(turn, binding);
        try { this.persist({ onlyTurn: turn.id }); }
        catch (error) { this.emit('action-error', '群聊记录身份保存失败：' + error.message); }
      });
      const recover = (error, loss = 0) => {
        // 用户取消了这次启动（cancelStart 关掉的就是这条连接）：不是断线，不自动重连、不按守卫断线改回终端（复核 d97355388 P1-1）。
        if (this.client !== client || this.closed || this.fellBack || this.startCancelledClient === client) return;
        const record = this.groupRecoveryRecord;
        if (record) {
          // serve 进程又退出了：记录不会再写，立刻按已读到的收尾并重连（A 线原规则）。
          // 只是事件流断了（serve 还活着，Stop hook 可能还在写）：按记录核对只读本机文件、和连接无关，不打断它，
          // 不当场按还没确认的初稿收尾（审查 8d107edec-3 缺陷 B）；核对落定后再重连。
          if (client.closed && this.serveExited(error)) record.stop.abort('serve-exit');
          if (!record.reconnectScheduled) {
            record.reconnectScheduled = true;
            const reconnect = () => setTimeout(() => recover(error, loss), 0);
            void record.done.then(reconnect, reconnect);
          }
          return;
        }
        this.groupRecoveryPending = true;
        this.emit('group-recovery');
        setTimeout(() => this.recover(client, error, loss), 0);
      };
      if (typeof this.options.permissionGate === 'function') client.sendRetry = false;
      client.on('disconnect', error => recover(error));
      client.on('transport-disconnect', error => {
        // 这一轮事件流断过（重订后可能收到重推的旧消息事件）：收尾时按会话记录核对回答（负责人 #946 底线）。
        // 消息还没发出去时断的不算这一轮断过。
        if (this.client === client && this.active && !(client.pending && !client.pending.submitted)) this.active.transportCut = true;
        this.serveTrace('stream-lost', { active: !!this.active, terminal: !!this.terminal, error: String(error?.message || error || '').slice(0, 80) });
        recover(error, client.streamLosses);
      });
      return client;
    };
    // 未输入的卡片没有工具会话，不应阻止最后一张在用卡关闭后的空闲回收。
    if (this.runtime.connection === 'unstarted' && options.acquireSharedHost) {
      this.host.release();
      this.host = options.host = null;
    }
  }
  print() { /* 后台显示的是真实终端，结构化输出只进卡片 */ }

  // 卡片成员（组队、群聊）：serve 的权限请求先交成员守卫在进程内作答，见 core/member-card-gate.js。
  // 不论这一轮是卡片发起的还是在接上的终端（「后台」）里手打的，只要是这个会话（含它的子 Agent）的请求，一律过守卫。
  async request(message) {
    const p = message?.params || {};
    // 无人值守的自动派活会话（options.noChoiceReason）：CodeAgent 发来的选择题直接拒，不挂在没人看的卡片上；
    // 模型照「自动分配任务」规则按最合理假设继续（叠加设置里也整类禁了提问工具，这里兜住仍发来的）。
    if (this.options.noChoiceReason && message.method === 'session/request_permission' && p.toolCall?._meta?.qwenQuestions) {
      this.questionsRejected = (this.questionsRejected || 0) + 1;
      this.serveTrace?.('question-auto-rejected', { count: this.questionsRejected });
      const reject = (p.options || []).find(o => /^reject/.test(String(o.kind || '')))?.optionId || 'cancel';
      return this.client.respond(message.id, { outcome: { outcome: 'selected', optionId: reject } });
    }
    if (typeof this.options.permissionGate === 'function' && message.method === 'session/request_permission' && !p.toolCall?._meta?.qwenQuestions
      && p.sessionId === this.threadId && !this.restoring) return this.gatePermission(message);
    // 「权限·完全放开」下 CodeAgent 仍发来的工具授权（2026-12-09，反馈 4 人：完全开放仍弹审批、搜索也要确认）：
    // Hub 已在每条消息带 permission_mode=bypassPermissions，CodeAgent 自己还要问时，按本人选的「完全放开」代答「允许一次」，
    // 和其他卡片一族（permissionPolicy=bypass）一致；CodeAgent 的提问（要本人回答的题）照旧交卡片。别的档位不动。
    if (this.options.permissionMode === 'bypassPermissions' && typeof this.options.permissionGate !== 'function'
      && message.method === 'session/request_permission' && !p.toolCall?._meta?.qwenQuestions && !this.options.permissionPolicy) {
      this.options.permissionPolicy = 'bypass';
      try { return super.request(message); } finally { delete this.options.permissionPolicy; }
    }
    return super.request(message);
  }
  async gatePermission(message) {
    const p = message.params || {};
    const gate = require('./member-card-gate');
    const active = this.active, client = this.client, epoch = this.runtime.epoch;
    if (active) { try { this.acknowledge(); } catch { /* 只是活动时间 */ } }
    const callId = p.toolCall?.toolCallId;
    const permission = p.toolCall?._meta?.servePermission || String(p.toolCall?.title || '').split(' · ')[0];
    const name = gate.toolName(permission), input = gate.toolInput(p.toolCall?.rawInput);
    // 从判定开始到作答记录写好之前都登记为「在途」：快命令的执行完成事件可能比 respond 的 HTTP 回包先到，
    // 事后核对先等它落定再取记录，免得一次性放行已被消耗、核对又判拒，误报守卫失效（AG 审查 2）。
    const settleGate = this.beginGate(callId, name, input);
    let verdict = { decision: 'deny', reason: '守卫判定出错', guardError: true };
    try { verdict = await this.judgeTool(permission, p.toolCall?.rawInput); }
    catch (error) { settleGate(); throw error; }
    // 这一轮在等待判定时已经停止或换了连接：照旧按取消作答（不替它放行）。
    const stale = response => ((active && (this.active !== active || active.cancelling)) || this.client !== client || this.runtime.epoch !== epoch || this.closed ? this.cancelResponse(message) : response);
    const options = p.options || [];
    const deny = verdict.decision === 'deny';
    let reason = '';
    if (deny && this.options.guardNoLeader) {
      // 纯群聊成员：群里没有负责人可放行，拒绝原因随这次作答交给模型即可（审查 P1-3）。
      reason = this.guardText(String(verdict.reason || '已被成员守卫拦下。'));
    } else if (deny) {
      reason = String(verdict.reason || '已被成员守卫拦下，负责人已收到。');
      // 卡片上常驻一行「等负责人放行」（不随本轮结束收起），下一条消息发出时收起；不显示成空闲或卡住。
      if (this.guardWaitNotice) this.emit('action-error-cleared', this.guardWaitNotice);
      this.guardWaitNotice = '等待负责人放行：成员守卫拦下了一步操作——' + reason.slice(0, 300);
      this.emit('action-error', this.guardWaitNotice);
      if (active) (this.guardDenials || (this.guardDenials = [])).push(reason.slice(0, 600));
      this.publishLite({ memberGuardWait: { reason: reason.slice(0, 300), at: Date.now() } });
    }
    const option = deny ? (options.find(o => o.kind === 'reject_once') || options.find(o => o.kind === 'reject_always'))?.optionId || 'reject'
      : (options.find(o => o.kind === 'allow_once') || options.find(o => o.kind === 'allow_always'))?.optionId || 'once';
    // 事后核对要分清三种结局：已拒绝、回复没送到、真的放行（见 auditUngatedTool）。只有回复送到才算数。
    try {
      const sent = await client.respond(message.id, { outcome: { outcome: 'selected', optionId: option }, ...(deny ? { message: reason } : {}) }, null, stale);
      // 只有真的把「放行」送到了 serve 才记放行：请求已不在、这一轮已停（按取消作答）都不算。
      const allowedSent = !deny && sent?.sent === true && sent.reply === option;
      this.recordGate(callId, name, input, allowedSent ? 'allowed' : deny ? 'denied' : 'not-sent', reason);
    } catch (error) {
      this.recordGate(callId, name, input, 'reply-failed', reason);
      throw error;
    } finally {
      settleGate();
      // 守卫判定出错（不是规则拦下）：这台卡片上的守卫不可靠，改回终端（终端方式有 hook 守卫，P1-1）。
      if (verdict.guardError && !this.guardLeaving && !this.closed) void this.guardFallback('成员守卫在卡片方式下判定出错，已自动改用终端方式继续：' + String(verdict.reason || '').slice(0, 200), 'guard-error');
    }
  }
  // 交成员守卫判定一个工具调用。出错、没给结论一律按拒绝（guardError，调用方随后改回终端，P1-1）。
  // 补丁类工具（patch / apply_patch）：取出补丁里的每个文件逐一按 Edit 判定，任何一个被拒就拒；一个也取不出就拒（P1-2）。
  async judgeTool(permission, rawInput, { audit = false } = {}) {
    const gate = require('./member-card-gate');
    const name = gate.toolName(permission), raw = rawInput && typeof rawInput === 'object' ? rawInput : {};
    const guardError = reason => ({ decision: 'deny', reason, guardError: true });
    // 只认两种结论：{decision:'allow'} 放行、{decision:'deny'} 按规则拒；其余形状（空、{decision:'ask'}、{}、字符串、大写 'DENY'）
    // 一律按守卫出错拒绝并改回终端（m69 审查 P1-1）。
    // 每次判定有外层时限（AG P1-1①）：守卫里任何一步挂住（不可达的网络路径等），到时按出错拒绝并改回终端。
    const limitMs = Number(this.options.gateTimeoutMs) > 0 ? Number(this.options.gateTimeoutMs) : 30_000;
    const ask = async (toolInput, rawFor) => {
      let timer = null;
      const v = await Promise.race([
        this.options.permissionGate({ toolName: name, toolInput, raw: rawFor, cwd: this.options.cwd, ...(audit ? { audit: true } : {}) }),
        new Promise(resolve => { timer = setTimeout(() => resolve({ timedOut: true }), limitMs); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
      if (v?.timedOut) return guardError(`成员守卫 ${Math.round(limitMs / 1000)} 秒没给出结论，这一步先不放行；这名成员会改用终端方式继续。`);
      if (v && typeof v === 'object' && (v.decision === 'allow' || v.decision === 'deny')) return v;
      return guardError('成员守卫没有给出看得懂的结论，这一步先不放行；这名成员会改用终端方式继续。');
    };
    // deny 自检（最长 180 秒）在单次判定的 30 秒时限之外先等完（AG 复审 P1-1：放在里面会被 30 秒截断、把正常成员踢回终端）。
    if (!audit && typeof this.options.beforeSend === 'function') {
      let why = '';
      try { why = await this.options.beforeSend(); } catch (error) { why = '没能确认卡片方式的禁用规则生效：' + String(error?.message || error).slice(0, 200); }
      if (why) return guardError(why);
    }
    try {
      // 补丁检测不只看 Edit（AG P1-3②）：任何权限名带了补丁正文字段都按补丁逐文件判。
      const patch = gate.patchTargets(permission, raw);
      // MultiEdit 一次改多个文件：edits[] 里每个文件逐一判，一个也取不出就拒（AG P1-3②）。
      if (Array.isArray(raw.edits) && raw.edits.length) {
        const files = [...new Set(raw.edits.map(e => e && typeof e === 'object' ? gate.toolInput(e).file_path : null).concat(gate.toolInput(raw).file_path).filter(v => typeof v === 'string' && v))];
        if (!files.length) return { decision: 'deny', reason: '这一步要改的文件取不出来，先不放行；请逐个文件修改。' };
        for (const file of files) {
          const verdict = await ask({ file_path: file }, { ...raw, file_path: file });
          if (verdict.decision !== 'allow') return verdict;
        }
        if (!patch.isPatch) return { decision: 'allow' };
      }
      if (patch.isPatch) {
        if (!patch.files.length) return { decision: 'deny', reason: '补丁里解析不出要改哪些文件，这一步不放行；请改用 Edit / Write 逐个文件修改。' };
        if (patch.tooMany) return { decision: 'deny', reason: `这个补丁一次改 ${patch.files.length} 个文件，超过 ${gate.PATCH_MAX} 个，这一步不放行；请拆成小补丁分批修改。` };
        for (const file of patch.files) {
          const verdict = await ask({ file_path: file }, { ...raw, file_path: file });
          if (verdict.decision !== 'allow') return verdict;
        }
        return { decision: 'allow' };
      }
      return await ask(gate.toolInput(raw), raw);
    } catch (error) {
      console.warn('[member-card-gate] 判定出错，拒绝：', error?.message || error);
      return guardError('守卫判定出错，这一步先不放行；这名成员会改用终端方式继续（终端方式有守卫）。');
    }
  }
  gateKey(toolName, input = {}) { return 'fp:' + toolName + ' :: ' + String(input.command || input.file_path || '').trim(); }
  beginGate(callId, toolName, input = {}) {
    if (!this.gateInflight) this.gateInflight = new Map();
    let done = () => {};
    const promise = new Promise(resolve => { done = resolve; });
    const keys = [callId ? 'call:' + callId : '', this.gateKey(toolName, input)].filter(Boolean);
    for (const k of keys) this.gateInflight.set(k, promise);
    let settled = false;
    return () => { if (settled) return; settled = true; for (const k of keys) if (this.gateInflight.get(k) === promise) this.gateInflight.delete(k); done(); };
  }
  async waitGateSettled(callId, toolName, input = {}, ms = 5000) {
    const pending = (callId && this.gateInflight?.get('call:' + callId)) || this.gateInflight?.get(this.gateKey(toolName, input));
    if (!pending) return;
    let timer = null;
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); })]);
    clearTimeout(timer);
  }
  // 守卫作答记录：按调用号，也按「工具 + 命令/文件」（真机 12-05：权限请求里的调用号可能与执行记录对不上）。30 分钟内有效。
  recordGate(callId, toolName, input = {}, outcome, reason = '') {
    const now = Date.now();
    if (!this.gateOutcomes) this.gateOutcomes = new Map();
    for (const [k, v] of this.gateOutcomes) if (now - v.at > 30 * 60_000) this.gateOutcomes.delete(k);
    // 没有命令也没有文件（只有补丁正文）时不写指纹键：空指纹会让之后任何同类调用都对上这条旧记录（AG P2-3）。
    const what = String(input.command || input.file_path || '').trim();
    const fp = what ? 'fp:' + toolName + ' :: ' + what : '';
    const entry = { outcome, reason: String(reason || ''), at: now, keys: [callId ? 'call:' + callId : '', fp].filter(Boolean) };
    if (callId) this.gateOutcomes.set('call:' + callId, entry);
    if (fp) this.gateOutcomes.set(fp, entry);
  }
  gateOutcome(callId, toolName, input = {}) {
    return (callId && this.gateOutcomes?.get('call:' + callId))
      || this.gateOutcomes?.get('fp:' + toolName + ' :: ' + String(input.command || input.file_path || '').trim()) || null;
  }
  // 事后核对用：取到就作废（一条作答记录只认一次执行），免得旧的同指纹放行盖住后来又执行的同一条命令（第三轮审查）。
  takeGateOutcome(callId, toolName, input = {}) {
    const entry = this.gateOutcome(callId, toolName, input);
    if (entry) for (const k of entry.keys || []) if (this.gateOutcomes.get(k) === entry) this.gateOutcomes.delete(k);
    return entry;
  }
  // 安全网：受守卫的工具执行成功了，却没有一条送到的「放行」记录。
  //   有放行记录 → 正常；有拒绝记录且输出就是拒绝原因（serve 把被拒那条以完成回报）→ 正常；
  //   其余（没问过、回复没送到、拒绝了却真的执行了）→ 按守卫重判（audit：不消耗放行、不记为被拦），该拦的改回终端并叫醒负责人。
  async auditUngatedTool(info = {}) {
    const gate = require('./member-card-gate');
    const extra = Array.isArray(this.options?.auditExtraTools) ? this.options.auditExtraTools.map(n => String(n).toLowerCase()) : [];
    // WebFetch 也核对（E7 复审四 P0-1）：超长网址外发要能事后发现并改回终端。
    const fetchTool = /^(web_?fetch|fetch)$/i.test(String(info.tool || ''));
    const audited = gate.isGuarded(info.tool) || fetchTool || (extra.length && extra.includes(gate.toolName(info.tool).toLowerCase()));
    if (!info.callID || !audited || this.guardLeaving || this.closed) return;
    const name = gate.toolName(info.tool), input = gate.toolInput(info.input);
    await this.waitGateSettled(info.callID, name, input);
    if (this.guardLeaving || this.closed) return;
    const record = this.takeGateOutcome(info.callID, name, input);
    if (record?.outcome === 'allowed') return;
    if (record?.outcome === 'denied' && this.looksRejected(info.output, record.reason)) return;
    const verdict = await this.judgeTool(info.tool, info.input, { audit: true });
    if (verdict?.decision !== 'deny' || this.guardLeaving || this.closed) return;
    if (verdict.guardError) { void this.guardFallback('成员守卫在卡片方式下核对出错，已自动改用终端方式继续：' + String(verdict.reason || '').slice(0, 200), 'guard-error'); return; }
    const why = record?.outcome === 'reply-failed' ? '守卫的回复没送到 serve' : record?.outcome === 'denied' ? '守卫拒绝了却仍被执行' : '没经过守卫';
    void this.guardFallback(`成员守卫在卡片方式下没有拦住一步危险操作（${why}），已自动改用终端方式继续：` + String(verdict.reason || '').slice(0, 200), 'bypass');
  }
  // 输出为空：说不准是被拒还是真执行了（第三轮审查），不当拒绝，交守卫重判、按安全默认处理。
  looksRejected(output, reason = '') {
    const text = String(output || '');
    if (!text.trim()) return false;
    if (reason && text.includes(reason.slice(0, 40))) return true;
    return /reject|denied|not allowed|refus|拒绝|拦截|拦下/i.test(text.slice(0, 2000));
  }
  // 守卫相关的改回终端：先让原 serve 会话这一轮停下（退场），再放开「在途回合不休眠」闸门，最后请 Hub 用终端方式按同一会话续上。
  // 不记 serve 故障冷却（不是服务坏了）。
  // 顺序：不论卡片有没有在途轮次（接上的终端里也可能在跑），都先请 serve 停下这个会话并等它确认空闲（最多约 10 秒）。
  // 确认停下才放开「在途回合不休眠」闸门、请 Hub 改用终端；等不到确认就不切（旧 serve 可能还在跑），卡片上留原因和「重试 / 强制切换」。
  // force：用户点了「强制切换」——不再等确认，按中断收尾这一轮后切换。
  // 正在离开卡片（已改道，或按守卫要求正在停 / 被挡住待「重试 / 强制切换」）：不再补发拦截原因、不再重复核对，
  // 免得补发的那条新开一轮，把「停下之后报空闲」又顶回忙碌（单测里稳定复现过）。
  guardText(text) { return String(text ?? ''); }
  get guardLeaving() { return this.fellBack === true || this.guardSwitching === true || !!this.guardPendingSwitch; }
  async guardFallback(reason, guardReason, { force = false } = {}) {
    if (this.closed || this.guardSwitching || this.guardReleased) return;
    reason = this.guardText(reason);
    this.guardSwitching = true;
    // 同步告诉 Hub「正在改回终端」：这期间发来的消息（含自检失败抛 SERVE_HANDOVER 的那条）等改道落定再发，
    // 不抢在 serve-fallback 之前判成改道失败（审查 P0-2）。落定（改道、被挡住或会话已关）时发 guard-switch-settled。
    this.emit('guard-switch-start', { guardReason });
    try {
      console.warn('[member-card-gate] 改回终端：', String(this.id || '').slice(0, 8), guardReason, force ? '(强制)' : '', reason);
      this.fallbackReason = reason;
      // 排队待发的消息（含上一轮补发的拦截原因）先扣住：否则停下那一刻队列会自动发出下一条、新开一轮，把「停下」又顶回忙碌。
      // 扣住的消息改道时随 serve-fallback 一并交给终端会话（_snapshotPendingPrompts）。
      try { this.promptQueue?.hold?.(this.guardText('成员正按守卫要求从卡片改回终端，消息未发送')); } catch { /* 只是暂停发送 */ }
      // 群聊这一轮在会话记录里已经答完（按绑定的 uuid 认）：先按记录收尾、把回答交回群聊，再停 serve、改回终端（审查 P0-1）。
      await this.salvageGroupTurnFromTranscript();
      if (this.closed) return;
      const stopped = await this.stopServeTurn();
      if (this.closed) return;
      if (!stopped && !force) {
        this.guardPendingSwitch = { reason, guardReason };
        this.emit('guard-switch-blocked', { reason, guardReason });
        return;
      }
      if (this.active) { try { this.finish(this.active, 'interrupted', new Error(reason)); } catch (error) { console.warn('[member-card-gate] 收尾这一轮失败：', error?.message || error); } }
      this.guardPendingSwitch = null;
      this.guardReleased = true;
      this.fellBack = true;
      this.emit('serve-fallback', { reason, phase: 'runtime', guardBypass: true, guardReason, hasThread: !!this.threadId, pendingPrompts: this._snapshotPendingPrompts() });
    } finally {
      this.guardSwitching = false;
      this.emit('guard-switch-settled', { fellBack: this.fellBack === true });
    }
  }
  // 守卫要求改回终端前：群聊卡片这一轮若在会话记录里已答完，按记录收尾（客户端补齐正文、按「答完」结束本轮）。
  // 没答完、认不出、或连接已关：不动，后面照原规则停下并按中断收尾。最多等 2 秒收尾落定。
  async salvageGroupTurnFromTranscript() {
    const active = this.active, client = this.client;
    const turn = active && this.history.get(active.turnId);
    if (!turn?.requireTranscriptIdentity || !client || client.closed || !client.pending) return false;
    let file;
    try { file = client.locateTranscript?.(); } catch { file = null; }
    const outcome = file ? this.groupTranscriptOutcome(file, active, turn) : null;
    if (outcome?.status !== 'completed' || this.active !== active || !client.pending) return false;
    try { client.settleFromTranscript(client.pending, outcome); }
    catch (error) { console.warn('[member-card-gate] 按会话记录收尾失败：', error?.message || error); return false; }
    const end = Date.now() + 2000;
    while (this.active === active && Date.now() < end && !this.closed) await new Promise(resolve => setTimeout(resolve, 20));
    return this.active !== active;
  }
  // 「重试 / 强制切换」：卡片上的按钮经主进程调到这里。
  retryGuardSwitch({ force = false } = {}) {
    const pending = this.guardPendingSwitch;
    if (!pending || this.closed) return { ok: false, message: '这张卡片没有待切换的操作' };
    void this.guardFallback(pending.reason, pending.guardReason, { force });
    return { ok: true };
  }
  // 请 serve 停下这个会话，等到它报空闲且卡片这边没有在途轮次。返回是否确认停下。
  // 确认已停 = 停止请求被 serve 接受（2xx）且之后收到新的状态事件报空闲；连不上、请求被拒（如 503）、
  // 只有停止前的旧空闲状态都算确认不了（终审）。确认不了时卡片给「重试 / 强制切换」。
  // 还没建出服务端会话（启动竞态：自检结论先到）= 没有回合可停，直接算停下；之后 _start 见到 guardReleased 不再建会话。
  // 停止前本就空闲（卡片没有在途轮次、事件流一直连着、状态是 idle、没接过后台终端）：serve 对空闲会话的停止请求可能不再报新状态，
  // 停止请求被接受后静候 1 秒仍无忙碌迹象即算停下（终审 4）；其余情况要等停止之后的新空闲，或直接问后台连着两次都答空闲（398）。
  async stopServeTurn() {
    const client = this.client;
    if (!client || !client.sessionId) return true;
    // 还没发出去的一条（在等事件流）先退回，不能在停下之后又发出去。
    if (client.pending && !client.pending.submitted) client.rejectBeforeSend('正在改用终端方式，这条消息未发出。', true);
    // serve 进程已退出：没有谁还能接着跑这一轮，算停下（审查 P0-1：以前这里恒为「确认不了」，卡死在待切换）。
    if (client.closed) return this.serveExited();
    const idleBefore = () => !this.active && !client.pending && !client.busyWithoutPrompt && !this.terminal
      && client.serveStatus === 'idle' && !!client.sse && client.statusFresh !== false;
    const wasIdle = idleBefore();
    // 一个限时管到底：先发停止（不等重订），事件流断着就同时在后台重订，再等停止之后的新空闲；重订本身不占用额外时间（终审）。
    const end = Date.now() + (this.options.guardAbortWaitMs || 10_000);
    const seqBefore = client.statusSeq || 0;
    let resubscribing = null;
    const resubscribe = () => {
      if (client.sse || resubscribing || typeof client.ensureEvents !== 'function') return;
      resubscribing = Promise.resolve().then(() => client.ensureEvents()).catch(() => false).finally(() => { resubscribing = null; });
    };
    resubscribe();
    let accepted = false;
    try {
      const res = await client.call('POST', `/api/v2/session/${encodeURIComponent(client.sessionId)}/abort${client.query}`, {}, Math.max(500, Math.min(5000, end - Date.now())));
      accepted = !!res && res.status >= 200 && res.status < 300;
      if (!accepted) console.warn('[member-card-gate] serve 停止请求未被接受：', res?.status);
    } catch (error) { console.warn('[member-card-gate] 请 serve 停下这一轮失败：', error?.message || error); }
    if (!accepted) return false;
    if (wasIdle) {
      const quietUntil = Math.min(end, Date.now() + 1000);
      while (Date.now() < quietUntil && idleBefore() && !this.closed) await new Promise(resolve => setTimeout(resolve, 100));
      if (idleBefore()) return true;
    }
    const settled = () => !this.active && !client.pending && (client.statusSeq || 0) > seqBefore && client.serveStatus === 'idle';
    // 事件流断着时，停止换来的那条「空闲」会落在空档里再也等不到（真后台实测，空闲成员断流后必停在「待切换」）：
    // 停止被接受之后直接问后台，隔半秒以上连着两次答复都空闲才算停下。答别的、没有这个会话、接口不在，都不算。
    // 主对话空闲不等于都停了：派出去的子任务、后台任务、终端里发起的命令，只要还有一样没结束或说不清，就不自动切（398 审查 P0）。
    let idleSince = 0, askable = true, askedAt = 0;
    const nothingElse = states => !this.active && !client.pending && !client.busyWithoutPrompt && !this.terminal && !this.terminalCommandBusy && !client.backgroundTasks?.size
      && [...(client.children || new Map())].every(([sid, child]) => (states[sid]?.type ? states[sid].type === 'idle' : child?.done === true))
      // 这台后台只给这一名成员用时，上面任何一个会话在忙都是它的；多人共用时别人的会话不算。
      && !(client.guardChildren && !client.guardTracked && Object.values(states).some(s => s?.type && s.type !== 'idle'));
    const askIdle = async () => {
      if (!askable || Date.now() - askedAt < 500) return false;
      askedAt = Date.now();
      const res = await client.call('GET', '/api/v2/session/status' + client.query, undefined, Math.max(500, Math.min(3000, end - Date.now())));
      if (res?.status === 404) askable = false;
      const states = res?.status === 200 ? res.json?.data || res.json : null;
      if (states?.[client.sessionId]?.type !== 'idle' || !nothingElse(states)) { idleSince = 0; return false; }
      // 间隔按收到答复的时刻算：问得慢时，两次答复可能紧挨着。
      if (!idleSince) { idleSince = Date.now(); return false; }
      return Date.now() - idleSince >= 500;
    };
    while (!settled() && Date.now() < end && !this.closed) {
      resubscribe(); // 等的过程中事件流断了：后台重订，接着等新的空闲
      if (await askIdle()) return true;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return settled();
  }

  // Lite 专用的界面状态（沉默提示、子任务）：只在内容变了时推一次，和待发队列同一种直接发布方式。
  publishLite(patch) {
    const changed = Object.entries(patch).some(([key, value]) => JSON.stringify(this.runtime[key] ?? null) !== JSON.stringify(value ?? null));
    if (!changed) return;
    this.runtime = { ...this.runtime, ...patch, revision: (this.runtime.revision || 0) + 1 };
    this.emit('state', this.runtime);
  }
  // 发出一轮后每 2 秒看一眼活动时间戳；轮次结束就收起提示、停表。
  startLiteWatch() {
    if (!this.liteParity.silenceHint || this.liteWatchTimer || this.closed) return;
    const interval = this.options.liteWatchTickMs || WATCH_TICK_MS;
    let expectedAt = Date.now() + interval;
    this.liteWatchTimer = setInterval(() => {
      const now = Date.now();
      this.tickLiteWatch(now, expectedAt);
      expectedAt = now + interval;
    }, interval);
    this.liteWatchTimer.unref?.();
  }
  stopLiteWatch() {
    clearInterval(this.liteWatchTimer);
    this.liteWatchTimer = null;
    this.liteWatchSeen = false;
    this.liteWatchIdleTicks = 0;
    this.publishLite({ liteWatch: null, liteLink: null, receiptProgress: null, receiptQueued: false, receiptTurn: null });
  }
  // 并行执行时只要还有工具在时限内就继续等，不能用最后启动的短命令覆盖长命令。
  // 工具没声明时限且事件流连着，沿用长命令的 30 分钟观察期。断流核对仍按原来的 10 分钟。
  runningTool(active) {
    const grace = this.options.liteToolGraceMs ?? TOOL_WAIT_GRACE_MS;
    const fallback = this.options.liteToolDefaultMs ?? (this.client?.sse && !this.client.sse.destroyed ? 30 * 60_000 : TOOL_WAIT_DEFAULT_MS);
    const limitOf = timeout => (Number.isFinite(timeout) && timeout >= 1000 ? Math.min(timeout, TOOL_WAIT_MAX_MS) : fallback) + grace;
    let pick = null;
    for (const item of this.items.values()) {
      if (item.type !== 'acpTool' || item.status !== 'inProgress') continue;
      const since = Number(item.hubRunningAt || item.hubStartedAt) || 0;
      if (!since || since < active.at - 2000) continue;
      const limitMs = limitOf(Number(item.rawInput?.timeout));
      if (pick && pick.since + pick.limitMs >= since + limitMs) continue;
      const name = item.hubTool?.name || String(item.title || '工具').split(' · ')[0];
      pick = { name: String(name).slice(0, 40), since, limitMs };
    }
    const fromTranscript = this.liteActivity.transcriptTool;
    if (fromTranscript && fromTranscript.startedAt >= active.at - 2000 &&
        (!pick || fromTranscript.startedAt + limitOf(Number(fromTranscript.timeoutMs)) > pick.since + pick.limitMs)) {
      pick = { name: fromTranscript.name, since: fromTranscript.startedAt, limitMs: limitOf(Number(fromTranscript.timeoutMs)) };
    }
    return pick;
  }
  tickLiteWatch(now = Date.now(), expectedAt = now) {
    const active = this.active;
    if (!active || this.closed) {
      // 这一轮已经结束，或发出前就失败（30 秒内一直没有轮次）：停表。
      this.liteWatchIdleTicks = (this.liteWatchIdleTicks || 0) + 1;
      if (this.liteWatchSeen || this.closed || this.liteWatchIdleTicks > 15) this.stopLiteWatch();
      return;
    }
    this.liteWatchSeen = true; this.liteWatchIdleTicks = 0;
    const pending = this.client?.pending;
    if (pending?.ahead || this.runtime.connection !== 'connected' || this.runtime.state !== 'running' ||
        (this.runtime.turnId && this.runtime.turnId !== active.turnId) ||
        (this.runtime.submission?.status === 'unknown' && !this.runtime.progressAfterUnknown)) {
      if (this.runtime.liteWatch) this.publishLite({ liteWatch: null });
      return;
    }
    const workingMs = this.options.liteWorkingMs || WORKING_HINT_MS, stuckMs = this.options.liteStuckMs || STUCK_HINT_MS;
    // 等用户回答、正在停止时不算沉默。
    const waitingUser = (this.runtime.requests || []).length > 0, cancelling = !!active.cancelling;
    const start = Math.max(active.at, pending?.admittedAt || 0, timerResumeAt(active, expectedAt, now));
    const eventAt = Math.max(this.liteActivity.eventAt, pending?.lastEventAt || 0, start);
    const visibleAt = Math.max(this.liteActivity.visibleAt, start);
    let watch = null;
    if (!waitingUser && !cancelling && now - visibleAt >= workingMs) {
      const step = this.liteActivity.step || '';
      const tool = this.runningTool(active);
      // 工具还在它自己的时限内：写「正在等 X」，不报卡住。
      if (tool && now - tool.since < tool.limitMs) watch = { phase: 'tool', since: tool.since, tool: tool.name, step, turnId: active.turnId };
      else if (now - eventAt >= stuckMs && !(!active.accepted && this.firstReplyGrace(pending, start, now, stuckMs))) {
        watch = { phase: 'stuck', since: eventAt, step, turnId: active.turnId, ...(tool ? { tool: tool.name } : {}) };
      }
      else watch = { phase: 'working', since: start, quietSince: visibleAt, step, turnId: active.turnId };
    }
    this.publishLite({ liteWatch: watch });
  }
  // 重连会重建状态对象：把退路开关带过去，同时清掉旧 serve 实例留下的后台/定时状态。
  reconnect() {
    const result = super.reconnect();
    this.runtime = { ...this.runtime, liteParity: this.liteParity, background: null, scheduledWakeup: null, sessionCrons: null };
    return result;
  }
  async _send(text, options = {}) {
    // 斜杠命令先分流（Lite 体验补齐 slashRoute）：卡片里办完的直接返回，不进本轮沉默计时。
    // literal：用户对「没有这个命令」再按一次 Enter，按原文当普通话发（审查 P1-6）。
    if (this.liteParity?.slashRoute && !options.literal && typeof text === 'string' && text.trimStart().startsWith('/')) {
      const handled = await this.liteSlash(text.trim());
      if (handled) return handled;
    }
    // 后台终端里正跑着命令（/init 等，serve 忙但不是卡片发的这一轮）：卡片这条先等它结束再发，不和终端那一轮并发分叉（审查 P1-5）。
    // 终端里用户自己发的话被卡片接管时（adopting）不等。
    const record = this.groupRecoveryRecord;
    if (record) {
      record.stop.abort(options.externalPrompt ? 'external-prompt' : 'hub-prompt');
      // A Hub send can wait for the last read before introducing a new prompt.
      // A terminal send is already underway, so adopt its SSE traffic immediately.
      if (!options.externalPrompt) await record.done;
    }
    // 补发的停止按会话生效，不能让它误停刚发出的下一轮。
    if (this.retryStop && !options.externalPrompt) await this.retryStop;
    if (this.client?.busyWithoutPrompt && !options.externalPrompt) {
      await this.waitServeIdle();
      if (this.retryStop) await this.retryStop;
    }
    return super._send(text, { ...options, onDurable: binding => {
      this.beginLiteTurn();
      options.onDurable?.(binding);
    } });
  }
  beginLiteTurn() {
    this.clearTurnNotices();
    if (this.runtime.liteWatch || this.runtime.liteLink) this.publishLite({ liteWatch: null, liteLink: null });
    if (this.permissionExpiredNotice) {
      this.permissionExpiredNotice = false;
      this.emit('action-error-cleared', PERMISSION_EXPIRED_NOTICE);
    }
    // 新一轮从零计：上一轮的「最近一步」不带过来。
    this.liteActivity = { eventAt: 0, visibleAt: 0, step: '' };
    this.liteWatchSeen = false;
    this.liteWatchIdleTicks = 0;
    this.startLiteWatch();
  }
  // 首字排队不占用已拿到执行位置后的等待时间。
  sharedQueueDelay(id, ms) {
    if (this.closed || !this.active || (id && this.active.id !== id)) return 0;
    const pending = this.client?.pending;
    if (pending?.ahead) return ms;
    return pending?.admittedAt ? Math.max(0, ms - (Date.now() - pending.admittedAt)) : 0;
  }
  cancelQueuedPrompt({ epoch, turnId }) {
    if (this.closed || !turnId || this.active?.turnId !== turnId || this.runtime.epoch !== epoch ||
        !this.client?.pending?.ahead || this.client.pending.submitted) {
      return { ok: false, message: '这条消息已不在排队，未取消。' };
    }
    return this.interrupt();
  }
  ackStillAlive(active, ms) {
    if (active !== this.active) return 0;
    const delay = this.sharedQueueDelay(active.id, ms);
    if (delay) return delay;
    const pending = this.client?.pending;
    if (!this.liteParity.activityTimeout || this.closed) return 0;
    const client = this.client;
    if (!client || client.closed || !pending) return 0;
    const now = Date.now();
    const last = Math.max(pending.lastEventAt || 0, this.liteActivity.eventAt || 0, pending.cutAt || 0);
    if (last && now - last < ms) return Math.min(ms, last + ms - now);
    return this.firstReplyGrace(pending, Math.max(pending.admittedAt || active.at, lastResumeAt()), now, ms);
  }
  firstReplyGrace(pending, start, now, ms) {
    if (this.active?.inferredResumeAt) return 0; // 唤醒已经给过一个周期，不再凭共享心跳叠加。
    // 只收到请求回执或连接心跳，再给一次等待时间。其他会话共用的连接活着，不代表本条一直有进展。
    if (!pending || !this.client?.sse || this.client.sse.destroyed || !(pending.receivedAt || pending.heartbeatAt)) return 0;
    return Math.max(0, Math.min(ms, start + 2 * ms - now));
  }
  noteProgress() {
    const wasUnknown = this.runtime.submission?.status === 'unknown' && !this.runtime.progressAfterUnknown;
    super.noteProgress();
    if (wasUnknown && this.runtime.progressAfterUnknown) this.clearTurnNotices(isTurnNotice);
  }
  // Hub 重启后恢复会话：上次没结束的一轮按 CodeAgent 会话记录收尾（答完了就补齐正文），记录里没有终态就按中断收尾；
  // 不再报「结果不明」、不卡住下一条（Lite 体验补齐 quietResume）。只看本机记录文件，不调用未经证实的服务端接口。
  async settleUnfinishedOnResume({ uncertain, retryTurnId, recordEvidence, allowLateRecord = this.resumeReason === 'serve-exit' }) {
    if (!this.liteParity.quietResume && ![...this.history.values()].some(turn => turn.status === 'inProgress' && turn.requireTranscriptIdentity)) return false;
    // 只在冷启动（Hub 重启后第一次连）或 serve 进程确实退出后重连时收尾：serve 还活着、只是断线或超时落成「不明」时，
    // 用户点「重连」不能把可能仍在跑的那一轮判成已结束。
    if (this.everConnected && this.resumeReason !== 'serve-exit') return false;
    const submission = this.runtime.submission;
    const staleSubmission = submission && ['unknown', 'submitting', 'accepted'].includes(submission.status);
    const open = [...this.history.values()].filter(turn => turn.status === 'inProgress'
      && (this.liteParity.quietResume || turn.requireTranscriptIdentity) && (!retryTurnId || retryTurnId === turn.id));
    if (!uncertain && !open.length && submission?.status !== 'unknown') return false;
    const client = this.client;
    const tail = recordEvidence ? null : await readResumeTranscript(client?.locateTranscript?.());
    const now = Date.now();
    const last = open.at(-1);
    for (const turn of open) {
      const items = [...(turn.items || [])];
      const { outcome, userMatched, nextUser } = recordEvidence || (turn === last || turn.userMessageIds?.length
        ? await resumeTranscriptEvidence(tail, turn) : NO_TRANSCRIPT_EVIDENCE);
      if (this.closed || this.client !== client) return false;
      if (this.history.get(turn.id) !== turn) continue;
      // 记录里的终点还待确认（只剩答完标记，Stop hook 可能还没写反馈）：也交给按记录核对的那一段，等确认后再收尾（审查 P1-2）。
      const unconfirmed = allowLateRecord && turn.requireTranscriptIdentity && (!outcome || outcome.tentative === true);
      if (retryTurnId && unconfirmed) return false;
      const serveInterrupted = this.resumeReason === 'serve-exit';
      const promptDelivered = userMatched || turn.promptDelivered === true || !!turn.userMessageIds?.length
        || (turn.id === submission?.turnId && submission.status === 'accepted')
        || items.some(item => item.type !== 'userMessage');
      const notDelivered = serveInterrupted && turn.requireTranscriptIdentity && !promptDelivered && !nextUser
        && !!client?.host?.configDir && !client.host.remote;
      let status = unconfirmed ? 'inProgress' : 'interrupted';
      let error = unconfirmed ? undefined : notDelivered ? SERVE_EXIT_NOT_DELIVERED
        : serveInterrupted ? SERVE_EXIT_INTERRUPTED : RESUME_INTERRUPTED;
      if (!unconfirmed && outcome?.status === 'completed') {
        status = 'completed'; error = undefined;
        fillAnswerFromRecord(items, outcome.blocks, { identity: turn.requireTranscriptIdentity, idPrefix: `${turn.id}:message:resume-${outcome.id}:`, now });
      } else if (!unconfirmed && outcome?.status === 'failed') { status = 'failed'; error = outcome.error; }
      // 没结束的工具一并按中断记，卡片上不留转圈。
      const settledItems = items.map(item => item.type === 'acpTool' && item.status === 'inProgress' ? { ...item, status: 'failed', isError: true } : item);
      this.history.set(turn.id, { ...turn, transcriptUnconfirmed: unconfirmed || undefined, items: settledItems, status, error,
        hubCompletedAt: unconfirmed ? undefined : turn.hubCompletedAt || now,
        ...(turn.requireTranscriptIdentity && status === 'interrupted' ? {
          recoveryReason: notDelivered ? 'serve_restart_not_delivered' : serveInterrupted ? 'serve_restart_interrupted' : 'hub_restart_interrupted',
          ...(serveInterrupted ? { promptDelivered: !!promptDelivered } : {}), answerText: '',
        } : {}),
        ...(!unconfirmed && typeof outcome?.answerText === 'string' ? { answerText: outcome.answerText } : {}) });
      // 历史库只在新轮次时整轮写条目，补上的正文、改了状态的工具要逐条写进去，重启后才读得回。
      const before = new Map((turn.items || []).map(item => [item.id, item]));
      try { this.historyStore()?.saveItems(turn.id, settledItems.filter(item => before.get(item.id) !== item)); }
      catch (error) { this.backstage?.note?.(this.label, '收尾条目保存失败：' + error.message); }
      if (!unconfirmed) this.backstage?.note?.(this.label, `恢复时收尾上次未结束的一轮：${status === 'completed' ? '按会话记录补齐' : status === 'failed' ? '会话记录里是报错' : '按中断收尾'}`);
    }
    const owned = open.find(turn => ownsSubmission(turn, submission));
    const resolved = owned && this.history.get(owned.id);
    const unresolved = resolved?.transcriptUnconfirmed;
    if (unresolved) {
      this.apply({ type: 'submission', submission: { ...submission, status: 'unknown', error: '正在核对后台记录' } });
    } else if (staleSubmission && (owned || (!retryTurnId && this.liteParity.quietResume && submission.status === 'unknown'))) {
      const keep = ['unknown', 'submitting'].includes(submission.status) && !['completed', 'failed'].includes(resolved?.status)
        && resolved?.recoveryReason !== 'serve_restart_not_delivered';
      this.apply({ type: 'submission', submission: { ...submission, status: 'reviewed', error: undefined,
        ...(keep ? { priorUnknown: archiveUnknown(submission) } : {}) } });
    }
    if (last && (!retryTurnId || !this.runtime.turnId || this.runtime.turnId === last.id)) {
      const settled = this.history.get(last.id);
      // 当前轮次的条目以 this.items 为准（persist 会用它回写这一轮），这里对齐成收尾后的条目。
      this.items = new Map(settled.items.map(item => [item.id, item]));
      if (!settled.transcriptUnconfirmed) {
        this.apply({ type: 'snapshot', thread: { id: this.threadId, status: { type: 'idle' }, turns: [{ id: last.id, status: settled.status }] } });
      }
    }
    return true;
  }

  async settleRecoveredGroupTurn(turnId, stop) {
    const client = this.client;
    const configDir = client?.host?.runConfigDir || client?.host?.configDir;
    const idleMs = configDir ? this.options.groupRecoveryRecordIdleMs ?? GROUP_RECOVERY_RECORD_IDLE_MS : 0;
    const tentativeMs = this.options.groupRecoveryTentativeMs ?? GROUP_RECOVERY_TENTATIVE_MS;
    const name = `${client?.sessionId}.jsonl`;
    let watcher, notify, changed = false;
    const wake = () => { changed = true; notify?.(); };
    const watch = () => {
      try {
        // Watch the projects directory so creation or replacement of a session's
        // file also wakes recovery. Ignore events from other sessions.
        watcher = fs.watch(path.join(configDir, 'projects'), { recursive: true, persistent: false }, (event, filename) => {
          if (!filename || path.basename(filename) === name || (event === 'rename' && !path.extname(filename))) wake();
        });
        watcher.on('error', () => { watcher?.close(); watcher = null; wake(); });
      } catch { /* The projects directory may not exist yet. */ }
    };
    const wait = ms => {
      if (changed) return Promise.resolve();
      return new Promise(resolve => {
        const timer = setTimeout(() => notify(), ms);
        notify = () => { clearTimeout(timer); notify = null; resolve(); };
      });
    };
    const stillRecovering = () => !this.closed && this.client === client && this.history.get(turnId)?.transcriptUnconfirmed;
    if (!stillRecovering()) return;
    let quietSince = performance.now(), previousSize = 0, lastRecord, tentativeRecord, tentativeAt = 0;
    let evidence = NO_TRANSCRIPT_EVIDENCE;
    this.groupRecoveryRecordTurnId = turnId;
    this.emit('group-recovery');
    this.on('exit', wake);
    stop.addEventListener('abort', wake);
    try {
      while (stillRecovering()) {
        changed = false;
        if (!watcher && idleMs) watch();
        const file = client?.locateTranscript?.();
        const stat = file && await fs.promises.stat(file).catch(() => null);
        if (!stillRecovering()) return;
        const record = stat ? `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}` : '';
        // 终端来了新提问（external-prompt）：不再读之后写下的记录（新提问那一轮的行没有边界可分），只用之前读到的。
        if (lastRecord !== record || (stop.aborted && stop.reason !== 'external-prompt')) {
          if (lastRecord !== undefined && stat?.size > previousSize) quietSince = performance.now();
          lastRecord = record;
          previousSize = stat?.size || 0;
          const turn = this.history.get(turnId);
          evidence = await resumeTranscriptEvidence(await readResumeTranscript(file), turn);
          if (!stillRecovering()) return;
        }
        // 待确认的终点：第一次看到先记下，下一次核对记录没变才算数（Stop hook 可能还没把反馈行写进来）。
        const held = !!evidence.outcome?.tentative;
        if (held && tentativeRecord !== lastRecord) { tentativeRecord = lastRecord; tentativeAt = performance.now(); }
        if (!held) tentativeRecord = undefined;
        const ready = !!evidence.outcome && (!held || performance.now() - tentativeAt >= tentativeMs);
        const remaining = idleMs - (performance.now() - quietSince);
        // An event during the asynchronous read must be checked before declaring
        // a quiet timeout. A same-size change can carry new terminal metadata.
        if (!stop.aborted && !ready && !evidence.nextUser && changed) continue;
        if (stop.aborted || ready || evidence.nextUser || remaining <= 0) {
          // A terminal prompt is already running. Without its boundary in the
          // record we cannot assign new assistant rows read after its SSE event.
          // 新提问之前已经从记录读到本轮的终点（含待确认的）：照它收尾，不抹成中断（审查 8d107edec-3 缺陷 C）。
          if (stop.reason === 'external-prompt' && !evidence.nextUser) {
            const kept = ['completed', 'failed'].includes(evidence.outcome?.status) ? evidence.outcome : null;
            evidence = { ...evidence, outcome: kept, nextUser: true };
          }
          await this.settleUnfinishedOnResume({ uncertain: true, retryTurnId: turnId, allowLateRecord: false, recordEvidence: evidence });
          if (!this.closed && this.client === client) this.persist();
          return;
        }
        await wait(held ? Math.max(0, Math.min(remaining, tentativeMs - (performance.now() - tentativeAt)))
          : watcher ? remaining : Math.min(remaining, GROUP_RECOVERY_RECORD_WATCH_RETRY_MS));
      }
    } finally {
      watcher?.close();
      this.off('exit', wake);
      stop.removeEventListener('abort', wake);
      this.groupRecoveryRecordTurnId = null;
      this.groupRecoveryPending = false;
      this.emit('group-recovery');
    }
  }

  async readOutcome(turnId, { reconcileTranscript = false } = {}) {
    const recorded = await super.readOutcome(turnId);
    const turn = this.history.get(turnId) || this.fullHistory().find(entry => entry.id === turnId);
    // 刚收尾的轮次 readOutcome 先读内存里的结果（不带 recoveryReason），按历史里的轮次补上。
    const reason = recorded?.recoveryReason ?? turn?.recoveryReason;
    if (!reconcileTranscript || !['serve_restart_interrupted', 'serve_restart_not_delivered', 'answer_unverified'].includes(reason)) return recorded;
    if (!turn?.requireTranscriptIdentity) return recorded;
    // 收尾时核对不上回答的那一轮（会话记录晚落盘等）：点「提取」时按同一套口径再核对一次，核得上就按记录里的回答交出（复核 9d3f92e95 P0-2b）。
    if (reason === 'answer_unverified') {
      const user = turn.items?.find(item => item.type === 'userMessage');
      const text = (user?.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n');
      const verdict = this.checkTurnTranscript(turn, { at: turn.hubStartedAt || 0, text });
      if (!verdict.ok) return recorded;
      this.serveTrace('verify-ok', { basis: verdict.basis, via: 'extract' });
      return { ...recorded, status: 'completed', answerText: verdict.answerText, text: verdict.answerText, error: undefined,
        message: undefined, errorInfo: undefined, recoveryReason: undefined, promptDelivered: true };
    }
    const recovered = await readStoredCodeAgentOutcome({ configDir: this.host?.runConfigDir || this.host?.configDir, cwd: this.options.cwd, sessionId: this.threadId, turn });
    if (recovered?.status !== 'completed') return recorded;
    return { ...recorded, ...recovered, recoveryReason: undefined, promptDelivered: true };
  }

  async prepareOnInput() {
    if (this.closed || this.runtime.connection !== 'unstarted') return;
    if (!this.options.acquireSharedHost) return this.start();
    // 输入、粘贴、清空草稿都不应创建工具进程。输入时先唤醒共享服务；
    // 紧跟的发送会从同一后台取得已在进行的 ensure，草稿不会长期持有引用。
    if (!this.draftWarm) {
      const host = this.options.acquireSharedHost();
      this.draftWarm = (async () => {
        try { await host.ensure(); }
        finally { host.release(); }
      })().finally(() => { this.draftWarm = null; });
    }
    await this.draftWarm;
  }

  // 首次连接（或重连）失败：记进账号冷却账本，请 Hub 无感改回终端方式；错误照原样抛给直接调用方。
  async _start() {
    // 已经请 Hub 改回终端（守卫要求）：不再新建 serve 会话（终审 4：自检结论先于会话就绪到达的竞态）。
    if (this.guardReleased || this.startBlockedReason) throw serveHandoverError(this.fallbackReason || this.startBlockedReason);
    const cancelSeq = this.startCancelSeq || 0;
    if (this.runtime.connection === 'unstarted') {
      this.publishLite({ state: 'unknown', connection: 'connecting', lazyStart: false,
        connectingSince: Date.now(), reason: '正在准备 CodeAgent' });
    }
    try {
      const result = await super._start();
      this.everConnected = true;
      // 读一次当前模型支不支持思考（模型清单 supports_thinking），不支持的不发 thinking_config（审查 P1-4）。
      // 不论有没有选过档位都查：之后用思考档按钮或 /effort 切档时也要知道模型支不支持（审查 r2-2）。
      if (this.liteParity?.effort) void this.client?.checkThinking?.().catch(() => {});
      if (!this.host?.remote) serveFallback.clearCooldown(this.host?.configDir);
      return result;
    } catch (error) {
      if (error?.code === SERVE_HANDOVER) throw error; // 已在改道（守卫要求），不是 serve 故障，不记冷却、不重复发改道
      // 用户在启动中点了停止（AcpSession.cancelStart，main 的「启动中可停止」）：不是 serve 故障，不记冷却、不改回终端，
      // 卡片停在「已取消启动」，点「重新启动」再起（并入 main，负责人 #793）。
      if ((this.startCancelSeq || 0) !== cancelSeq) throw error;
      if (!this.closed && !this.fellBack && this.host?.remote) { this.remoteLost(error?.message || String(error)); throw error; }
      if (!this.closed && !this.fellBack) {
        const reason = error?.message || String(error);
        serveFallback.recordFailure(this.host?.configDir, reason);
        this.fellBack = true;
        this.fallbackReason = reason;
        this.emit('serve-fallback', { reason, phase: this.everConnected ? 'runtime' : 'startup', hasThread: !!(this.threadId || this.options.resumeId),
          pendingPrompts: this._snapshotPendingPrompts() });
      }
      throw error;
    }
  }
  // 还没送进 serve、留在待发队列里的用户消息（回执里如实报数）。已提交、结果不明的轮次不在这里，绝不重发。
  _snapshotPendingPrompts() {
    const out = [];
    for (const record of this.promptQueue?.records || []) {
      if (this.promptQueue.launching === record) continue;
      if (typeof record.text === 'string' && record.text.trim()) out.push({ id: record.id, text: record.text });
    }
    return out;
  }
  // 已经请 Hub 改回终端时，这条消息肯定没送进 serve：报「改道中、未发送」（notSent），
  async send(text, options = {}) {
    // 卡片成员：发出新消息（负责人回复、放行后重试、补发的拦截原因）就收起「等负责人放行」。
    if (!options.guardFollowUp) {
      this.guardFollowUpPending = false;
      if (this.runtime.memberGuardWait) this.publishLite({ memberGuardWait: null });
      if (this.guardWaitNotice) { this.emit('action-error-cleared', this.guardWaitNotice); this.guardWaitNotice = ''; }
    }
    // 改道时旧对象会被关掉（closed），所以这里只看 fellBack。
    // 远程主机正在重拨 ssh、或会话正在重新接上：等有结果再发（卡片上有「正在重连（第 N 次）」），不在旧连接上发出去丢掉。
    if (this.host?.remote) await this.waitRemoteSettled();
    if (this.remoteLostReason) throw Object.assign(new Error(`${this.remoteLostReason}。这条没有发出，点「核对连接」重新连接后再发。`), { notSent: true, remoteLost: true });
    // 守卫成员正在确认断开是不是 serve 被杀（guardDisconnect）：等结论和随后的重连落定再判，
    // 不在这期间把消息投给可能已失信的旧 serve，也不冲向已死的端口（复核 e21639fc3 P0）。
    if (this.guardDisconnecting) await this.waitGuardDisconnect();
    if (this.fellBack) throw serveHandoverError(this.fallbackReason);
    if (this.guardSwitching || this.guardPendingSwitch) {
      throw Object.assign(new Error(this.guardText('这名成员正按守卫要求从卡片改回终端，这条没有发出；卡片上点「重试」或「强制切换」后再发。')), { notSent: true, guardBlocked: true });
    }
    // 卡片成员：deny 自检有结论之前不发出消息（Read 不发权限请求，守卫拦不住，只能在发出前等，AG P1-1③）。
    // 结论不是「生效」：这条交给改道后的终端会话（改道由 session-manager 发起）。
    // 等待超过 0.5 秒时卡片上显示「正在核对禁用规则」，有结论后收起（m85 复审 P2-2：不让人以为没响应）。
    if (typeof this.options.beforeSend === 'function') {
      const { SELFCHECK_WAIT_NOTICE } = require('./native-action-notice');
      let shown = false;
      const timer = setTimeout(() => { if (!this.closed) { shown = true; this.emit('action-error', SELFCHECK_WAIT_NOTICE); } }, 500);
      timer.unref?.();
      let why = '';
      try { why = await this.options.beforeSend(); }
      finally { clearTimeout(timer); if (shown) this.emit('action-error-cleared', SELFCHECK_WAIT_NOTICE); }
      if (why) throw serveHandoverError(why);
    }
    try { return await super.send(text, options); }
    catch (error) {
      if (this.remoteLostReason && error?.notSent === true) throw Object.assign(new Error(`${this.remoteLostReason}。这条没有发出，点「核对连接」重新连接后再发。`), { notSent: true, remoteLost: true });
      // 守卫成员发出前事件流就断了：正在停下并改回终端，等有结论再交给终端发，不当场报失败。
      if (typeof this.options.permissionGate === 'function' && error?.notSent === true && !error.cancelled && !this.fellBack && (this.guardDisconnecting || this.groupRecoveryPending)) await this.waitGuardDisconnect();
      if (this.fellBack && error?.notSent === true) throw serveHandoverError(this.fallbackReason, error);
      const submission = this.runtime.submission;
      const id = options.clientSubmissionId;
      if (options.requireTranscriptIdentity && id && !error.notSent && submission?.id === id
          && (this.groupRecoveryPending || submission.status === 'unknown')) {
        const turnId = this.submissionTurnId(id);
        if (turnId) return { ok: true, sendStatus: 'recovering', mode: 'acp', clientSubmissionId: id,
          turnId, threadId: this.threadId };
      }
      throw error;
    }
  }
  async waitGuardDisconnect(limitMs = GUARD_DISCONNECT_SEND_WAIT_MS) {
    while (this.guardDisconnecting && !this.closed) await this.guardDisconnecting;
    const until = Date.now() + limitMs;
    while (!this.closed && !this.fellBack && Date.now() < until && (this.recovering || this.groupRecoveryPending)) await new Promise(resolve => setTimeout(resolve, 50));
  }
  // 远程：等主机重拨与会话重接都有结果（最长约 3 分钟，重拨用尽会进终态）。
  async waitRemoteSettled(limitMs = 180_000) {
    const until = Date.now() + limitMs;
    while (!this.closed && !this.remoteLostReason && Date.now() < until && (this.host?.starting || this.recovering)) {
      if (this.host?.starting) await this.host.starting.catch(() => {});
      else await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  acknowledge(options = {}) {
    if (this.active?.cancelling && this.runtime.receiptTurn?.id === this.active.turnId) return;
    const preserveUnknown = options.preserveUnknown === true || this.runtime.submission?.status === 'unknown';
    this.notePromptDelivered();
    // 迟到正文只证明已经执行，不能解除缺少终态的 unknown，也不能先闪出一次 accepted 状态事件。
    super.acknowledge({ ...options, preserveUnknown });
  }
  notePromptDelivered() {
    const turn = this.history.get(this.active?.turnId);
    if (!turn?.requireTranscriptIdentity || turn.promptDelivered === true) return false;
    turn.promptDelivered = true;
    return true;
  }
  finish(active, status, error, nativeResult, answerChecked = false) {
    // unknown 收敛统一延后到 super.finish() 持久化成功之后执行，避免核对未结束或落盘失败时抢先发布 accepted（#2899）。
    // serve 只报「空闲」、其实是被中途停下的（后台终端里按停止、别处中断）：不按「答完」收尾，卡片写「已中断」，
    // 不再出现「本轮已完成，没有回答正文」（2026-12-07 黄区：后台终端停止后卡片这么写，被当成答完了）。
    // 刚按会话记录收尾成「答完」的（客户端已按本轮起点认过终点）：不再倒序重扫改判，免得认到后来同一句话的那一轮（审查 r2）。
    if (status === 'completed' && this.transcriptSettled !== active) {
      const stopped = this.interruptedHere(active);
      if (stopped !== null) { status = 'interrupted'; error = stopped || error; }
    }
    // 底线（负责人 #946，真机 final6 G3）：经历过 serve 退出或事件流重订的群聊轮，按会话记录（uuid）核对本轮回答才交出去；
    // 核对上就用记录里的回答，核不上按「没取到回答，可重发或提取」收尾，不把可能是上一轮的正文当成本轮的。
    // 核对是异步的（记录可能晚落盘）：这一轮先不收尾，核对有了结论再按结论收尾（finishAfterAnswerCheck）。
    if (status === 'completed' && this.transcriptSettled !== active && !answerChecked && this.needsAnswerCheck(active)) {
      void this.finishAfterAnswerCheck(active, error, nativeResult);
      return undefined;
    }
    // 防静默丢答（负责人 #1004 P0）：群聊轮按「答完」收尾、正文却是空的，先按会话记录核对一次：记录里有回答就交出记录里的；
    // 记录里也确实没有，才按「没有输出正文」结算。
    if (status === 'completed' && this.transcriptSettled !== active && !answerChecked && this.emptyGroupAnswer(active)) {
      void this.finishAfterAnswerCheck(active, error, nativeResult, { emptyOnly: true });
      return undefined;
    }
    if (status !== 'completed') this.closeDanglingTools(active);
    try { return super.finish(active, status, error, nativeResult); }
    finally { this.clearTurnNotices(); this.stopLiteWatch(); void this.refreshContextUsage(); this.followUpGuardDenials(); }
  }
  // 卡片成员这一轮有操作被守卫拦下：轮次结束后把原因作为一条新消息补给成员（serve 若不把拒绝原因交给模型，模型也能知道为什么、不换法绕过）。
  // 每轮最多补一次；补发的这一轮本身不再触发补发。会话上挂「等负责人放行」状态，直到下一条消息发出。
  followUpGuardDenials() {
    const denials = this.guardDenials || [];
    this.guardDenials = [];
    if (!denials.length || this.closed || this.guardLeaving || this.guardFollowUpPending) return;
    this.guardFollowUpPending = true;
    const text = '【Hub 成员守卫】你刚才这一轮有操作被拦下：\n' + denials.slice(0, 3).map((d, i) => `${i + 1}. ${d}`).join('\n') +
      '\n不要换命令、脚本或通道绕过。先做不受影响的部分；确实需要这一步，就向负责人说明原因，等负责人放行后原样重试这一条。';
    setTimeout(() => {
      if (this.closed || this.guardLeaving) return;
      this.send(text, { guardFollowUp: true }).catch(error => console.warn('[member-card-gate] 补发拦截原因失败：', error?.message || error));
    }, 0);
  }
  // 这一轮要不要按会话记录核对回答（只看群聊轮）：换连接接回后的轮次（client.verifyAnswers）、本轮事件流断过（transportCut）。
  // 接回时读全了旧消息清单：只核对接回后的第一轮，之后靠预填挡；清单读不全或读不到（seedFailed）：这条连接上每一轮都核对（负责人 #958）。
  // 远程会话（SSH 试点）没有本机会话记录：清单读全了就不核对（只靠预填）；读不全或读不到时照样走核对，结果必然核不上，
  // 按「没取到」收尾——宁可拿不到也不拿旧的（负责人 #970，取舍交 m14 判）。
  needsAnswerCheck(active) {
    const turn = this.history.get(active?.turnId);
    if (!turn?.requireTranscriptIdentity) return false;
    const client = this.client;
    if (!client?.verifyAnswers && !active.transportCut) return false;
    if (client?.host?.remote && !client.seedFailed && !active.transportCut) { client.verifyAnswers = false; return false; }
    return true;
  }
  emptyGroupAnswer(active) {
    if (!this.history.get(active?.turnId)?.requireTranscriptIdentity) return false;
    return ![...this.items.values()].some(item => item.type === 'agentMessage' && !item.hubFailureNotice && String(item.text || '').trim());
  }
  async finishAfterAnswerCheck(active, error, nativeResult, { emptyOnly = false } = {}) {
    const client = this.client;
    const deadline = Date.now() + ANSWER_CHECK_WINDOW_MS;
    let verdict = this.verifyRecoveredAnswer(active);
    // 远程会话读不到本机会话记录，等也等不来：立即按「没取到」收尾（复核 97ada9d7a P2-1）。
    while (!verdict.ok && verdict.reason !== 'remote-no-transcript' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, ANSWER_CHECK_POLL_MS));
      // 等的时候这一轮已被别的路径收尾（断线、停止、关会话）或换了连接：不再按这次核对收尾。
      if (this.active !== active || this.closed || this.client !== client) return;
      verdict = this.verifyRecoveredAnswer(active);
    }
    if (this.active !== active || this.closed || this.client !== client) return;
    if (emptyOnly) {
      // 只是防丢答的补查：核对上就交出记录里的回答；核不上（记录里也没有）照原样按「答完、没有正文」结算，不改判失败。
      try {
        if (verdict.ok) {
          this.serveTrace('verify-ok', { basis: verdict.basis, via: 'empty-answer' });
          this.replaceAnswerItems(active, verdict.answerText);
          this.finish(active, 'completed', error, { ...(nativeResult || {}), answerText: verdict.answerText }, true);
        } else {
          this.serveTrace('empty-answer', { reason: verdict.reason });
          this.finish(active, 'completed', error, nativeResult, true);
        }
      } catch (finishError) { this.emit('action-error', '这一轮收尾失败：' + (finishError?.message || finishError)); }
      return;
    }
    try {
      if (verdict.ok) {
        // 只有核对成功、并且接回时旧消息清单读全了，才解除这条连接上的核对（复核 9d3f92e95 P1-4：失败后重发的下一轮防线不能撤）。
        if (client && !client.seedFailed) client.verifyAnswers = false;
        this.serveTrace('verify-ok', { basis: verdict.basis });
        this.replaceAnswerItems(active, verdict.answerText);
        this.finish(active, 'completed', error, { ...(nativeResult || {}), answerText: verdict.answerText }, true);
      } else {
        this.serveTrace('answer-unverified', { reason: verdict.reason });
        this.replaceAnswerItems(active, '');
        // 能「提取」：readOutcome({reconcileTranscript}) 认这个原因，再按会话记录核对一次（复核 9d3f92e95 P0-2b）。
        const turn = this.history.get(active.turnId);
        if (turn) Object.assign(turn, { recoveryReason: 'answer_unverified', promptDelivered: true });
        this.finish(active, 'failed', ANSWER_UNVERIFIED, { ...(nativeResult || {}), answerText: '' }, true);
      }
    } catch (finishError) { this.emit('action-error', '这一轮收尾失败：' + (finishError?.message || finishError)); }
  }
  // 卡片上这一轮的正文换成核对过的（核不上就清掉），卡片、outcome.text、轮次事件的 text 里不再留着事件流里可能是上一轮的正文（复核 9d3f92e95 P1-5）。
  replaceAnswerItems(active, text) {
    const messages = [...this.items.values()].filter(item => item.type === 'agentMessage' && !item.hubFailureNotice);
    const current = messages.map(item => item.text || '').join('\n\n').trim();
    if (text && current.replace(/\s+/g, ' ') === text.trim().replace(/\s+/g, ' ')) return;
    for (const item of messages) this.items.delete(item.id);
    if (text) {
      const id = active.turnId + ':message:verified';
      this.items.set(id, { id, type: 'agentMessage', text, hubStartedAt: Date.now(), hubItemOrder: this.items.size });
    }
    // 流式时正文已逐条写进 SQLite：已入库的轮次同步换掉库里的条目，否则重开会话旧正文复活（复核 97ada9d7a P1-2）。
    const store = this.storePath ? this.historyStore() : null;
    if (!store?.turns?.has(active.turnId)) return;
    try { store.replaceTurnItems(active.turnId, [...this.items.values()]); }
    catch (error) { this.storageError = error; throw error; }
  }
  // 按会话记录（群聊身份 uuid）核对本轮回答：{ok:true, answerText} = 核对上；{ok:false, reason} = 核不上。
  verifyRecoveredAnswer(active) {
    const turn = this.history.get(active?.turnId);
    if (!turn) return { ok: false, reason: 'no-turn' };
    return this.checkTurnTranscript(turn, { at: active.at, text: active.text || '' });
  }
  // 依据（按可靠程度）：① 本轮绑定的用户消息 id 正好等于会话记录用户行的 uuid → 按 uuid 认（A 线原路）；
  // ② 绑不上（真机 SSE 的用户消息 id 是 msg_ 编号、会话记录 uuid 是另一套，复核 9d3f92e95 P0-1）→ 只在发出前记下的
  //    会话记录长度（transcriptBase）之后找，且那段里恰好一条真提问、正文与本轮发出的提示原文逐字一致，才认（读取器原有的 !exact 分支）。
  // 两样都认不出 → 核不上。
  checkTurnTranscript(turn, { at, text }) {
    const client = this.client;
    if (client?.host?.remote) return { ok: false, reason: 'remote-no-transcript' };
    let file = null;
    try { file = client?.locateTranscript?.(); } catch { file = null; }
    if (!file) return { ok: false, reason: 'no-transcript' };
    let lines, verifiedBase;
    try {
      const fs = require('node:fs');
      const size = fs.statSync(file).size;
      const base = Number.isSafeInteger(turn.transcriptBase) && turn.transcriptBase >= 0 && turn.transcriptBase <= size ? turn.transcriptBase : null;
      const start = base !== null && size - base <= ANSWER_CHECK_MAX_BYTES ? base : Math.max(0, size - ANSWER_CHECK_MAX_BYTES);
      verifiedBase = base !== null && start === base;
      const fd = fs.openSync(file, 'r');
      let data;
      try { const buffer = Buffer.alloc(size - start); fs.readSync(fd, buffer, 0, buffer.length, start); data = buffer.toString('utf8'); }
      finally { fs.closeSync(fd); }
      lines = data.split(/\r?\n/);
      if (start > 0 && !verifiedBase) lines.shift();
    } catch (error) { return { ok: false, reason: 'read-failed' }; }
    const accept = (outcome, basis) => outcome?.status === 'completed' && typeof outcome.answerText === 'string' && outcome.answerText.trim()
      ? { ok: true, answerText: outcome.answerText, basis } : null;
    // 本轮有编号（真机 1.2615.02.05：会话记录用户行 uuid = prompt_async 的 message_id，m4 #985 实证）就只按编号认：
    // 认不上不再退回按原文认，否则父链剔除掉的旧续写、编号明确不同的同文旧提问会被原文那条路交出（复核 97ada9d7a P1-1）。
    if (turn.userMessageIds?.length) {
      const byId = transcriptTurnOutcome(lines, { startedAt: at, promptText: text, requireTranscriptIdentity: true,
        userMessageIds: turn.userMessageIds, uuidOnly: true, verifiedBase });
      return accept(byId, 'uuid') || { ok: false, reason: byId ? 'transcript-' + byId.status : 'transcript-unmatched' };
    }
    // 只有本轮完全没有编号（老 serve 既不回 message_id、也不回显用户消息）才按原文认。
    const byText = verifiedBase ? transcriptTurnOutcome(lines, { startedAt: at, promptText: text, requireTranscriptIdentity: true,
      userMessageIds: [], verifiedBase: true }) : null;
    return accept(byText, 'prompt-after-base') || { ok: false, reason: byText ? 'transcript-' + byText.status : verifiedBase ? 'transcript-unmatched' : 'no-base' };
  }
  // 这一轮是不是被中途停下的：返回 null = 不是；返回文字（可能为空）= 是，文字写进这一轮的说明。
  // 证据按可靠程度：卡片自己发了停止；CodeAgent 会话记录里本轮开始后出现「[Request interrupted」且之后没有再答完；
  // 读不到会话记录时，卡片上没有任何回答正文、还有工具停在「进行中」。
  interruptedHere(active) {
    if (active?.cancelling) return '';
    const items = [...this.items.values()];
    const hasText = items.some(item => item.type === 'agentMessage' && String(item.text || '').trim());
    const dangling = items.some(item => item.type === 'acpTool' && item.status === 'inProgress');
    const why = () => (this.tuiAbortAt && this.tuiAbortAt >= active.at - 2000 ? INTERRUPTED_IN_TERMINAL : INTERRUPTED_TEXT);
    const fromTranscript = this.transcriptSaysInterrupted(active);
    if (fromTranscript === true) return why();
    if (fromTranscript === false) return null;
    // 记录里还认不出终点（中断行可能比空闲晚落盘）：没有正文、或刚在后台终端按过停止，又有工具停在进行中 → 已中断。
    const abortedHere = this.tuiAbortAt && this.tuiAbortAt >= active.at - 2000;
    return dangling && (!hasText || abortedHere) ? why() : null;
  }
  // 读 CodeAgent 会话记录尾部，从这一轮的提问那一行起看（和按记录收尾同一套判定）：先遇到「[Request interrupted」行 → true；
  // 先答完 → false；认不出这一轮的起点、或读不到记录 → undefined。只按时间窗口看会把上一轮刚写下的中断行算到这一轮头上（2026-12-07 审查）。
  transcriptSaysInterrupted(active) {
    let file;
    try { file = this.client?.locateTranscript?.(); } catch { file = null; }
    if (!file) return undefined;
    const turn = this.history.get(active.turnId);
    if (turn?.requireTranscriptIdentity) return this.groupTranscriptSaysInterrupted(file, active, turn);
    try {
      const fs = require('node:fs');
      const size = fs.statSync(file).size, start = Math.max(0, size - INTERRUPT_SCAN_BYTES);
      const fd = fs.openSync(file, 'r');
      let text;
      try { const buffer = Buffer.alloc(size - start); fs.readSync(fd, buffer, 0, buffer.length, start); text = buffer.toString('utf8'); }
      finally { fs.closeSync(fd); }
      const lines = text.split(/\r?\n/);
      if (start > 0) lines.shift();
      // 卡片发的和接管的都按「正文对得上的最近一条用户行」认起点（adopted 那套边界：遇到对不上的更新提问就不认）。
      const outcome = transcriptTurnOutcome(lines, { startedAt: active.at, promptText: active.text || '', adopted: true });
      if (!outcome || outcome.status === 'running') return undefined;
      return outcome.status === 'interrupted';
    } catch { return undefined; }
  }
  // 群聊卡片轮次按群聊身份界定（审查 P0-4）：只认绑定的用户消息 uuid、从发出前的记录末尾往后读，不按正文和时间窗口认——
  // 否则 2 秒内重发、或群聊提示头前 200 字相同，会把上一轮的中断行算到刚答完的这一轮头上。身份还没绑定就认不出（undefined）。
  groupTranscriptSaysInterrupted(file, active, turn) {
    const outcome = this.groupTranscriptOutcome(file, active, turn);
    if (!outcome || outcome.status === 'running') return undefined;
    return outcome.status === 'interrupted';
  }
  groupTranscriptOutcome(file, active, turn) {
    if (!turn.userMessageIds?.length) return null;
    try {
      const fs = require('node:fs');
      const size = fs.statSync(file).size;
      const base = Number.isSafeInteger(turn.transcriptBase) && turn.transcriptBase >= 0 && turn.transcriptBase <= size ? turn.transcriptBase : null;
      const start = Math.max(size - INTERRUPT_SCAN_BYTES, base ?? 0);
      const fd = fs.openSync(file, 'r');
      let text;
      try { const buffer = Buffer.alloc(size - start); fs.readSync(fd, buffer, 0, buffer.length, start); text = buffer.toString('utf8'); }
      finally { fs.closeSync(fd); }
      const lines = text.split(/\r?\n/);
      if (start > 0 && start !== base) lines.shift();
      return transcriptTurnOutcome(lines, { startedAt: active.at, promptText: active.text || '', requireTranscriptIdentity: true,
        userMessageIds: turn.userMessageIds, uuidOnly: true, verifiedBase: base !== null && start === base });
    } catch { return null; }
  }
  // 收尾时还停在「进行中」的工具（中断、断线丢了结果）：标成「已中断」，卡片上不留转圈。
  closeDanglingTools(active) {
    const closed = [];
    for (const item of [...this.items.values()]) {
      if (item.type !== 'acpTool' || item.status !== 'inProgress') continue;
      const next = { ...item, status: 'interrupted', hubCompletedAt: item.hubCompletedAt || Date.now() };
      this.items.set(item.id, next);
      closed.push(next);
    }
    try { this.historyStore()?.saveItems(active.turnId, closed); } catch (storageError) { this.backstage?.note?.(this.label, '收尾条目保存失败：' + storageError.message); }
  }
  // 卡片与 serve 连接的关键节点各记一行（<数据目录>/logs/codeagent-serve-events.log，5 MB 轮转）：主进程控制台不落盘，
  // 现场出问题时只能靠它复盘（2026-12-07 黄区取证时找不到任何卡片侧记录）。只记时刻、会话前 8 位和事件名，不记对话内容。
  serveTrace(event, detail = {}) {
    try {
      const dir = this.options.logDir || (this.options.storeDir ? require('node:path').join(require('node:path').dirname(this.options.storeDir), 'logs') : '');
      if (!dir) return;
      const row = { ts: new Date().toISOString(), session: String(this.options.id || '').slice(0, 8), serve: String(this.client?.sessionId || this.threadId || '').slice(0, 8), event, ...detail };
      require('./log-rotate').appendRotating(require('node:path').join(dir, 'codeagent-serve-events.log'), JSON.stringify(row) + '\n');
    } catch { /* 记不进不影响会话 */ }
  }

  // ---- Lite 斜杠命令、思考强度、上下文用量（core/codeagent-lite-commands.js）----
  applyEffort(client = this.client) {
    if (!client) return;
    client.thinkingConfig = this.liteParity?.effort ? liteCommands.thinkingConfigFor(this.effort) : null;
    client.extraConfigOptions = this.liteParity?.effort ? liteCommands.effortConfigOptions(this.effort) : [];
    if (this.liteParity?.effort) this.configOptions = client.extraConfigOptions;
  }
  // 每轮结束读 serve 自己算的上下文用量（同 CLI /context），写进本轮记录并报给状态行；读不到就不显示，不估算。
  async refreshContextUsage() {
    const client = this.client;
    if (!this.liteParity?.contextUsage || this.closed || !client?.sessionId || client.closed) return null;
    // 查询期间可能已有下一轮发出，不把前一轮的用量写进它。
    const currentId = this.runtime.turnId;
    const turn = this.history.get(currentId) || [...this.history.values()].at(-1);
    let usage;
    try { usage = await client.readContext(); } catch { return null; }
    if (this.closed || this.client !== client || usage.used == null || !usage.size) return null;
    if (this.runtime.turnId !== currentId || (turn && this.history.get(turn.id) !== turn)) return null;
    // 写完让卡片重读一次：这一轮的统计行要立刻带上上下文百分比，不等下一次刷新。
    if (turn) { turn.contextUsage = { used: usage.used, size: usage.size }; try { this.changed(null, { onlyTurn: turn.id }); } catch { /* 记录保存失败另有提示 */ } }
    this.emit('usage', { last: { totalTokens: usage.used }, modelContextWindow: usage.size });
    return usage;
  }
  async liteSlash(text) {
    const client = this.client;
    let engine = [], engineKnown = false;
    try { if (client && !client.closed) { engine = await client.listCommands(); engineKnown = true; } } catch { /* 清单读不到：清单外的照常交给引擎 */ }
    let route = liteCommands.routeLiteSlash(text, { engine, engineKnown });
    // 命令清单没读到就分不清新补的命令是内置的还是同名技能：连上后再读一次。还读不到：/welink 在终端里执行，由 CodeAgent 自己认（它也是技能优先）；
    // 其余照旧交给引擎，不抢走用户的技能。
    if (route?.added && !engineKnown) {
      let timer;
      const list = await Promise.race([(async () => { await this.start(); return this.client.listCommands(); })().catch(() => null),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), WELINK_LIST_RETRY_MS); })]);
      clearTimeout(timer);
      if (list) { engine = list; engineKnown = true; route = liteCommands.routeLiteSlash(text, { engine, engineKnown }); }
      else if (route.name !== 'welink') return null;
    }
    if (!route) return null;
    const done = commandOutput => ({ ok: true, mode: 'acp-command', sendStatus: 'ok', commandOutput });
    const refuse = (message, code) => { throw Object.assign(new Error(message), { notSent: true, ...(code ? { code } : {}) }); };
    if (route.action !== 'undo') this.undoArmed = null;
    // 工具按需网关后台（core/codeagent-lazy-mcp.js）：/mcp 在卡片里直接列工具的真实状态——CodeAgent 自己的 /mcp 只看得到「连着网关」。
    const gatewayMcp = !!this.host?.lazyMcp;
    if (route.action === 'terminal' && route.name === 'mcp' && gatewayMcp) {
      const gw = require('./codeagent-mcp-gateway').peekGateway();
      const acct = this.host.configDir;
      const retry = /^retry\s+(\S.*)$/i.exec(route.args || '');
      if (retry) {
        const name = retry[1].trim();
        return done(gw && gw.retryTool(acct, name) ? `已清掉 ${name} 的失败记忆，下次调用会立即重新启动它。` : `${name} 现在没在冷却（或没有这个工具），下次调用会照常启动。`);
      }
      return done(liteCommands.toolStatusText(gw ? gw.toolStatus(acct) : []));
    }
    switch (route.action) {
      case 'blocked': return refuse(route.message || `/${route.name} 没有执行：它${route.reason}。`);
      case 'unknown': return refuse(liteCommands.unknownText(route), 'lite-unknown-command');
      case 'help': return done(liteCommands.helpText(engine, { gatewayMcp }));
      case 'context': {
        await this.start();
        if (!this.threadId) return refuse('会话还没建好，先发一句话再看上下文用量');
        const usage = await this.client.readContext(this.threadId);
        // 状态行用量只在 contextUsage 开着时刷新（关掉开关就完全不碰状态行，审查 ⑤）。
        if (this.liteParity?.contextUsage && usage.used != null && usage.size) this.emit('usage', { last: { totalTokens: usage.used }, modelContextWindow: usage.size });
        return done(liteCommands.contextText(usage));
      }
      case 'effort': {
        const note = this.client?.thinkingSupported === false ? `\n注意：当前模型 ${this.currentModel || ''} 不支持思考，档位不会发给它。` : '';
        if (!route.args) return done(`当前思考强度：${this.effort || '未指定（按 CodeAgent 默认）'}\n可选：${liteCommands.EFFORT_VALUES.join(' / ')}，例如 /effort high；off 为关闭思考${note}`);
        let result;
        try { result = await this.configure({ effort: route.args.toLowerCase() }); }
        catch (error) { return refuse(error.message); }
        return done(`思考强度已改为 ${result.effort}，下一条消息起生效。${note}`);
      }
      case 'compact': {
        await this.start();
        if (this.active) return refuse('这一轮还没结束，等它答完再压缩', 'lite-busy');
        if (this.client?.busyWithoutPrompt || this.terminalCommandBusy) return refuse('CodeAgent 正在执行别的操作（可能是后台终端里的命令），等它结束再压缩', 'lite-busy');
        if (!this.threadId) return refuse('会话还没有内容，不需要压缩');
        const startedAt = Date.now();
        const before = await this.client.readContext(this.threadId).catch(() => null);
        // 真机：summarize 同步返回 { result:'ok', summaryText }（约 30 秒）；刚压完读 context 是 0，要到下一轮才有新用量，所以不报「→ 0」。
        // 压缩在途（约 30 秒，不走发送队列）：登记出来，「改用终端模式继续」据此拦住（R22 P1-6）。
        this.compacting = true;
        let compacted;
        try { compacted = await this.client.compact(this.threadId, route.args); } finally { this.compacting = false; }
        const after = await this.refreshContextUsage().catch(() => null) || await this.client.readContext(this.threadId).catch(() => null);
        const secs = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
        const fmt = n => n.toLocaleString('en-US');
        const delta = before?.used != null ? (after?.used ? `：${fmt(before.used)} → ${fmt(after.used)} tokens（${after.percent ?? '?'}%）` : `（压缩前 ${fmt(before.used)} tokens，新用量下一轮显示）`) : '';
        const full = typeof compacted?.summaryText === 'string' ? compacted.summaryText.replace(/^[\s\S]*?Summary:\s*/, '').trim() : '';
        const summary = full.length > 600 ? full.slice(0, 600) + '…' : full;
        return done(`已压缩上下文${delta}，用时 ${secs} 秒。${route.args ? '\n保留要点：' + route.args : ''}${summary ? '\n\n摘要：\n' + summary : ''}`);
      }
      case 'undo': {
        // 撤销会连文件改动一起回退、且没有 /redo：第一次只说明要撤哪一问，60 秒内再发一次 /undo 才执行（审查 P1-3）。
        await this.start();
        if (this.active) return refuse('这一轮还没结束，先停止再撤销');
        if (this.client?.busyWithoutPrompt || this.terminalCommandBusy) return refuse('CodeAgent 正在执行别的操作（可能是后台终端里的命令），等它结束再撤销');
        if (!this.threadId) return refuse('这个会话还没有可撤销的提问');
        const target = await this.client.undoTarget(this.threadId);
        if (!target) return refuse('这个会话还没有可撤销的提问');
        const armed = this.undoArmed;
        if (!armed || armed.id !== target.id || Date.now() - armed.at > UNDO_CONFIRM_MS) {
          this.undoArmed = { id: target.id, at: Date.now() };
          return refuse(`还没撤销。/undo 会把上一问${target.text ? `「${target.text}」` : ''}连同它改动的文件一起回退，回退后不能恢复。\n确认的话，60 秒内再发一次 /undo。`, 'lite-undo-confirm');
        }
        this.undoArmed = null;
        await this.client.revertTo(this.threadId, target.id);
        void this.refreshContextUsage();
        return done(`已请 CodeAgent 撤销上一问${target.text ? `「${target.text}」` : ''}（对话与文件改动一起），下一条消息起按撤销后的上下文继续。卡片上的旧内容保留作记录。`);
      }
      case 'terminal': return this.runInTerminal(route);
      default: return null;
    }
  }
  // 只在终端界面里有的命令：开后台终端（同一个 serve 会话），等界面画完再代输入；结果在「后台」里看。
  async runInTerminal(route) {
    // 同一时间只代输入一条：等终端就绪的几秒里再来一条，两条会交错写进终端（审查 r2-3）。
    if (this.terminalCommandBusy) throw Object.assign(new Error(`上一条终端命令还在代输入，等它进了终端再执行 /${route.name}`), { notSent: true, code: 'lite-busy' });
    this.terminalCommandBusy = true;
    // 总超时（#139 遗留 P2-2）：开终端要先等 serve 连上，start 一直不返回时这条命令就永远挂着、「后台忙」标记一直为真，
    // 这个会话再也不会被自动回收。到点复位标记并报一句人话；迟到的那次开终端不再代输入。
    const ctx = { cancelled: false };
    const maxMs = Number(this.options?.terminalCommandMaxMs) || TERMINAL_COMMAND_MAX_MS;
    let timer;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        ctx.cancelled = true;
        reject(Object.assign(new Error(`后台终端 ${maxMs >= 60_000 ? `${Math.round(maxMs / 60_000)} 分钟` : `${Math.max(1, Math.round(maxMs / 1000))} 秒`}内没打开（CodeAgent 可能没连上），/${route.name} 没有执行；稍后再试，或重开这个会话`), { notSent: true, code: 'terminal-timeout' }));
      }, maxMs);
      timer.unref?.();
    });
    const run = this._runInTerminal(route, ctx);
    run.catch(() => { /* 超时后迟到的失败不再上报 */ });
    try { return await Promise.race([run, timeout]); }
    finally { clearTimeout(timer); this.terminalCommandBusy = false; }
  }
  async _runInTerminal(route, ctx = { cancelled: false }) {
    const busy = () => this.active ? `这一轮还没结束，等它答完再执行 /${route.name}`
      : this.client?.busyWithoutPrompt ? `CodeAgent 正在执行别的操作（可能是后台终端里的命令），等它结束再执行 /${route.name}` : '';
    if (busy()) throw Object.assign(new Error(busy()), { notSent: true, code: 'lite-busy' });
    // #2993 R1 P1-1：代输入命令本身还没写进终端，只占用了互斥锁 terminalCommandBusy；
    // 此时应忽略自身互斥锁，先把模型已过期的旧终端换新后再代输入，避免后续自动打开后台时把刚收到命令的旧终端杀掉。
    const opened = await this.attachTerminal({ replacingForCommand: true });
    if (opened?.notice) throw Object.assign(new Error(`${opened.message}这条命令要在后台终端里执行，没有发出。`), { notSent: true });
    // 就绪只看输入框有没有画出来，不看「一阵子没输出」：绿区真机 2026-12-25 录到终端先吐几个字节就静默约 3 秒，
    // 输入框 3.4～4.7 秒才出现，这之前打的字全丢；而出现之后欢迎页一直有动画，等静默会白等到上限。
    if (!opened?.reused) await this.waitTerminalBox(this.terminal, route.raw, TERMINAL_READY_MAX_MS, ctx);
    // 已经按超时报过错：不再代输入，这次新开的终端照常进入「没人看就收起」。
    if (ctx.cancelled) { if (!opened?.reused) this.detachTerminal(); return { ok: false, cancelled: true }; }
    if (!this.terminal) throw new Error('后台终端没能打开，命令没有执行');
    // 等终端就绪的这几秒里卡片可能已经发出新一轮：再核一次，不和它并发（审查 P1-5）。
    if (busy()) { if (!opened?.reused) this.detachTerminal(); throw Object.assign(new Error(busy()), { notSent: true, code: 'lite-busy' }); }
    const term = this.terminal;
    // 复用的终端可能正停在 WeLink 连接页：在那里再打字加回车，等于替用户按了确认。先读屏，停在那一页就不输入。
    if (opened?.reused && await this.welinkPageOpen()) {
      if (this.terminal !== term) throw Object.assign(new Error('后台终端刚关掉，命令没有执行，请再试一次'), { notSent: true });
      if (route.name !== 'welink') throw Object.assign(new Error(`后台终端正停在 WeLink 连接页，/${route.name} 没有执行：请先到「后台」按 Esc 回到输入框再试；已经在输入框的，过 1 分钟再试一次即可`), { notSent: true, code: 'lite-welink-page' });
      return { ok: true, mode: 'acp-command', sendStatus: 'ok', openBackstage: true,
        commandOutput: '后台终端已经打开过 WeLink 连接，没有重复输入。请在「后台」里接着选助手或扫码；没看到连接页时，在终端里输入 /welink。' };
    }
    if (this.terminal !== term) throw Object.assign(new Error('后台终端刚关掉，命令没有执行，请再试一次'), { notSent: true });
    if (ctx.cancelled) return { ok: false, cancelled: true };
    let typed = false, before = '';
    try {
      const box = await this.waitTerminalBox(term, route.raw, opened?.reused ? Math.max(TERMINAL_REUSED_BOX_MS, TERMINAL_READY_MAX_MS - (Date.now() - (this.terminalOpenedAt || 0))) : 0, ctx);
      if (box !== null) {
        before = await this.terminalEcho(route.raw); // 打字前先记下，免得把上一次的同名命令当成这一次的
        // 框里有字：不管多久以前打的都是用户的，不清、不打；只有 Hub 自己上次打进去、没提交的才清掉重来。
        const own = await this.terminalDraft();
        if (own === 'user') throw Object.assign(new Error(TERMINAL_DRAFT), { notSent: true, code: 'terminal-draft' });
        if (this.terminal === term && own === 'hub') term.write('\x15');
        typed = own === null ? false : await this.typeTerminalCommand(term, route.raw, ctx); // null：输入框刚好不见了，不盲打
      } else if (opened?.reused && this.terminal === term && !ctx.cancelled) {
        throw Object.assign(new Error(`后台终端现在不在输入框，/${route.name} 没有执行：请先到「后台」按 Esc 回到输入框再试`), { notSent: true, code: 'terminal-not-ready' });
      }
    }
    finally { if (!typed && !opened?.reused && this.terminal === term) this.detachTerminal(); }
    if (!typed) {
      if (ctx.cancelled) return { ok: false, cancelled: true };
      throw Object.assign(new Error(this.terminal !== term ? '后台终端刚关掉，命令没有执行，请再试一次'
        : `后台终端还没准备好接收输入，/${route.name} 没有执行；请过几秒再发一次，或到「后台」里直接输入`), { notSent: true, code: 'terminal-not-ready' });
    }
    if (route.name === 'welink') this.welinkHooks?.arm(); // 真要按回车了才登记：被草稿拦下、没打进去的不算进过连接页
    if (this.terminal === term) term.write('\r');
    const outcome = await this.terminalCommandOutcome(term, route.raw, before, ctx);
    if (outcome === 'executed') this.terminalTyped = null;
    // 只给这次新开的终端设「没人看就收起」；用户本来就开着的后台终端照旧，由界面的视图切换管（审查 r2-3）。
    if (!opened?.reused) this.detachTerminal();
    if (outcome === 'pending') throw Object.assign(new Error(`/${route.name} 已打进后台终端的输入框，但没有提交；请到「后台」里按一次回车`), { notSent: true, code: 'terminal-not-submitted' });
    // 回车按了，却没看到这条命令的结果或菜单：可能执行了也可能没有，不报成功，切到后台让用户自己看。
    if (outcome !== 'executed') return { ok: true, unconfirmed: true, mode: 'acp-command', sendStatus: 'unconfirmed', openBackstage: true,
      commandOutput: `没确认 /${route.name} 是否执行，请到后台看一眼；没有执行的话，在那里直接输入 ${route.raw} 并按回车。` };
    if (route.name === 'welink') return { ok: true, mode: 'acp-command', sendStatus: 'ok', openBackstage: true,
      commandOutput: '已在后台终端输入 /welink，请在「后台」里选助手或扫码。连上后可以点回卡片，后台终端会一直留着；关闭或手动休眠这个会话，连接会断开。' };
    return { ok: true, mode: 'acp-command', sendStatus: 'ok', openBackstage: true,
      commandOutput: `/${route.name}（${route.reason}）只在 CodeAgent 终端界面里有，已在后台终端代你输入；结果请在「后台」里看。` };
  }
  // 等后台终端画出输入框，返回框里的字；到点还没有、终端已换或已取消返回 null。
  async waitTerminalBox(term, raw, maxMs, ctx = {}) {
    for (const until = Date.now() + maxMs; ;) {
      const text = await this.terminalInputText(raw);
      if (!term || this.terminal !== term || ctx.cancelled) return null;
      if (text !== null || Date.now() >= until) return text;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  // 把命令打进终端，看到输入框里真的是它才算数（返回 true，由调用方按一次回车）；没看到就清掉重打，认不出输入框绝不当成打好了。
  async typeTerminalCommand(term, raw, ctx = {}) {
    const picker = require('./codeagent-model-picker'), typedSeq = () => picker.userInputSeq(this.options.id);
    const want = outcomes.squash(raw), seq = typedSeq(), until = Date.now() + TERMINAL_TYPE_MAX_MS;
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
    // 记下「Hub 自己打的、还没提交」：只在内存里，终端换了、用户按过键就作废；Hub 重启后没有记录，框里有字一律当用户的。
    this.terminalTyped = { term, raw, seq };
    for (let waitMs = TERMINAL_TYPE_WAIT_MS; ; waitMs = Math.min(waitMs * 2, 5000)) {
      term.write(raw);
      await pause(TERMINAL_ENTER_DELAY_MS);
      const end = Date.now() + waitMs;
      let text = await this.terminalInputText(raw);
      while (text !== want && Date.now() < end && this.terminal === term && !ctx.cancelled) { await pause(100); text = await this.terminalInputText(raw); }
      if (this.terminal !== term || ctx.cancelled) return false;
      // 用户这时也在终端里打字：不清、不重打、不按回车，框里留着他的字。
      if (typedSeq() !== seq || (text && text !== want && picker.userInputSince(this.options.id, Date.now() - TERMINAL_USER_TYPING_MS))) throw Object.assign(new Error(TERMINAL_USER_TYPING), { notSent: true, code: 'terminal-user-typing' });
      if (outcomes.typedInBox(text, raw)) return true;
      // 输入框不见了（打开了别的界面、正在重画）：等它回来再说，不往认不出的界面里送键。
      if (text === null && await this.waitTerminalBox(term, raw, until - Date.now(), ctx) === null) return false;
      // 重打之前总是先清一次：半截、叠成两遍的，还有画面还没画出来的，都不会拼到一起。
      if (typedSeq() !== seq) throw Object.assign(new Error(TERMINAL_USER_TYPING), { notSent: true, code: 'terminal-user-typing' });
      term.write('\x15');
      if (Date.now() >= until) return false;
      await pause(TERMINAL_ENTER_DELAY_MS);
    }
  }
  // 回车之后：'executed' 看到了这条命令的结果或菜单；'pending' 命令还在输入框里；'unknown' 都没看到（字被重画冲掉也在这里）。
  async terminalCommandOutcome(term, raw, before, ctx = {}) {
    return outcomes.waitOutcome(() => this.terminalLines(), raw, before, { maxMs: TERMINAL_SUBMIT_WAIT_MS, alive: () => this.terminal === term && !ctx.cancelled });
  }
  // 输入框里现在是谁的字：'' 没有（空框、灰色占位、推荐输入），'hub' 上次代输没提交、一字不差还在，'user' 用户的草稿。
  async terminalDraft() {
    const lines = await this.terminalLines(), box = require('./pty-prompt-submit').codeAgentInputBox(lines), text = outcomes.boxText(lines);
    const ink = box ? this.terminalScreen?.ink(box.at) : null;
    if (text === null) return null;
    // 占位提示真的画着、而且有自己的颜色时才记：空白或普通颜色记成「灰字」，会把光标在开头的草稿当成推荐输入。
    if (!text) { if (box.text && ink?.styled) this.terminalHintStyle = ink.style; return ''; }
    const picker = require('./codeagent-model-picker'), seq = picker.userInputSeq(this.options.id), mine = this.terminalTyped;
    const shown = require('./pty-prompt-submit').codeAgentInputRows(lines, box.at).join('\n').trim();
    if (mine && mine.term === this.terminal && mine.seq === seq && shown === mine.raw) return 'hub';
    // 推荐输入：光标还停在开头，而且是暗色、或颜色和占位提示一样。用户没按过键也不能放行：停止后 CodeAgent 会把整段提问放回框里，光标就在开头。
    // 拿不准的一律当草稿：命令晚一点执行，比清掉用户的字好。
    if (ink?.atStart && (ink.dim || ink.styled && ink.style === this.terminalHintStyle)) return '';
    return 'user';
  }
  async terminalEcho(raw) { return outcomes.commandEcho(await this.terminalLines(), raw); }
  // 后台终端从打开起一直跟着画的一屏：开多久、动画刷了多少都看得到输入框。终端退出就释放。
  trackTerminalScreen(term) {
    const screen = require('./welink-native/screen').createLiveScreen({ cols: this.cols, rows: this.rows });
    this.terminalScreen = screen;
    term.onExit(() => { screen.dispose(); if (this.terminalScreen === screen) this.terminalScreen = null; });
    // 欢迎页还空着时记住灰色占位的颜色（最多看 30 次，每秒一次），以后才分得清推荐输入和用户的草稿。
    const learn = left => { if (!left) return; const timer = setTimeout(async () => {
      if (this.terminalScreen !== screen || this.terminalHintStyle) return;
      try { await this.terminalDraft(); } catch { /* 下一次再看 */ }
      learn(left - 1);
    }, 1000); timer.unref?.(); };
    learn(30);
    return screen;
  }
  async terminalLines() {
    try { return await this.terminalScreen?.lines() ?? null; } catch { return null; }
  }
  // 后台终端输入框里现在的字（去掉空白，折行也能比）：空框是 ''，认不出输入框或读不到屏是 null。
  async terminalInputText(raw) { return outcomes.boxText(await this.terminalLines(), raw); }
  // 后台终端里连着、或可能连着 WeLink 个人助手：连接就在这个终端进程里，终端一关就断。
  // 「已连接」的文案没有真机核过，可能认不出：进过扫码、填写或选助手那几页、又没看到「已断开」的，按可能连着处理，不到点关；
  // 只看了一眼首次菜单就退出的不算。
  terminalThreadStale() {
    const launchedId = this.terminalLaunchConfig?.threadId;
    return !!(launchedId && this.threadId && launchedId !== this.threadId);
  }
  welinkHold() {
    if (!this.terminal) return false;
    const status = this.welinkHooks?.status?.();
    return !!status && (status.maybeLinked || status.onPage);
  }
  // 后台终端现在是不是停在 WeLink 连接页（认不出的页面宁可不输入）。
  async welinkPageOpen() {
    const hooks = this.welinkHooks;
    if (!hooks) return false;
    return require('./welink-native/link-detector').atWelinkPage(hooks.status(), hooks.readScreen, { always: true });
  }
  // 终端没了：清掉「已连」；连着 WeLink 时说一声，不悄悄断。closed（关会话、休眠）与用户亲手确认关的不提示。
  terminalGone(held, { quiet = false } = {}) {
    try { this.welinkHooks?.closed?.(); } catch { /* 清标记失败不影响关终端 */ }
    if (held && !quiet && !this.closed) this.notice('后台终端已关闭，里面的 WeLink 连接（如果连着）也随之断开；要继续用，请重新发 /welink。');
    this.emit('terminal-closed');
  }
  // serve 正忙着不是卡片发起的一轮（后台终端里的命令、serve 自己续跑）：等它空闲再发，最多等 10 分钟，之后照常发。
  async waitServeIdle(maxMs = SERVE_IDLE_WAIT_MS) {
    const until = Date.now() + maxMs;
    while (Date.now() < until && !this.closed && this.client?.busyWithoutPrompt) {
      // 后台命令结束立即唤醒，重连替换了 client 时仍按原周期复查。
      const client = this.client;
      await new Promise(resolve => {
        const wake = () => {
          clearTimeout(timer);
          client.off?.('serve-idle', wake);
          resolve();
        };
        const timer = setTimeout(wake, Math.min(300, until - Date.now()));
        client.once?.('serve-idle', wake);
      });
    }
  }
  // 用户点了「已核对，继续」：断线、结果不明的旧提示一并收起，不再挂到下一轮答完（审查 P1-3）。
  reviewUnknownSubmission(...args) {
    const result = super.reviewUnknownSubmission(...args);
    // 还有别的结果不明消息没核对：旧提示和暂停的排队消息都先留着，等最后一条核对完再一起放行（审查 r3 P1-2）。
    if (unknownSubmissionIds(this.runtime.submission).length) return result;
    this.clearTurnNotices();
    // 一键「继续发送」（Lite 体验补齐 continueQueue）：结果不明时被暂停的排队消息一并按原顺序发出，不用逐条点「确认发送」。
    if (this.liteParity.continueQueue) {
      const held = this.promptQueue.records.filter(record => record.status === 'held');
      if (held.length) {
        for (const record of held) { record.status = 'queued'; delete record.reason; }
        this.promptQueue.save();
        this.promptQueue.schedule();
        return { ...result, resumedQueued: held.length };
      }
    }
    return result;
  }
  notice(message) {
    if (this.active) this.turnNotices.add(message);
    this.emit('action-error', message);
  }
  clearTurnNotices(matches = () => true) {
    for (const message of this.turnNotices) {
      if (!matches(message)) continue;
      this.turnNotices.delete(message);
      this.emit('action-error-cleared', message);
    }
  }

  // 会话中途换权限档（输入框「权限」选择框，2026-12-07）：serve 按每条消息带的 permission_mode 执行（见 codeagent-serve-client.js
  // prompt_async），所以改连接上的值，下一条消息起生效；启动参数一起改，重建连接、接终端时沿用新档。
  // 后台终端开着时不能带着它切：终端里的 CLI 按它启动时的档执行，切了卡片也管不到终端里发的话。
  // Issue #1005（2026-12-11）：用户不知道后台终端在哪、怎么关。切回卡片后只在保温、没在跑命令的终端，直接收掉再切（下次点「后台」按新档重开）；
  // 用户正看着终端或终端里还有命令在跑时，报 terminal-open，界面给一键「关掉后台终端并切换」（closeTerminal: true，只关这个会话自己的终端）。
  async setPermissionMode(mode, { closeTerminal = false } = {}) {
    const value = require('./permission-modes').normalize('codeagent', mode);
    if (!value) throw new Error('CodeAgent 没有这一档权限');
    // 卡片成员（有成员守卫）：「完全放行」由 Hub 守卫自动批准实现，serve 必须照常发权限请求（复审四 P0-1，负责人 #1714 定）。
    // 只认会发请求的档位（默认、计划），完全放行与自动接受编辑都会让 serve 不再问、守卫就管不到。
    if (typeof this.options.permissionGate === 'function' && value !== 'default' && value !== 'plan') {
      throw new Error('群聊、组队的卡片成员已按「全部权限」运行（Hub 守卫自动批准，红线除外），不能切到不发权限请求的档位。');
    }
    let terminalClosed = await this.releaseTerminalForSwitch(closeTerminal);
    if (!this.client) {
      await this.start();
      // 等连接期间可能接上了后台终端：再核一次。
      terminalClosed = (await this.releaseTerminalForSwitch(closeTerminal)) || terminalClosed;
    }
    this.options.permissionMode = value;
    if (this.client) this.client.permissionMode = value;
    const pending = value === 'bypassPermissions' ? await this.allowPendingForBypass() : null;
    return { permissionMode: value, appliesOn: 'next-turn', ...(terminalClosed ? { terminalClosed: true } : {}),
      ...(pending?.allowed ? { autoAllowed: pending.allowed } : {}), ...(pending?.failed ? { autoAllowFailed: pending.failed } : {}) };
  }
  // 屏上已经挂着工具授权时切到「完全放行」：按本人刚选的档代答「允许一次」，不让人切完还得再点一次（2026-12-14 体检真机：
  // 确认中切完全放行，同一轮里后来的请求已自动放行，屏上这条却一直挂着）。提问（要本人回答的题）照旧留在卡片上。
  // 只代答 client 待答表里还在的：本人刚点过（回复在途）或已留给终端的不碰、不计数（复审 r1 P1-2）。只用「允许一次」，不让 serve 记住「始终允许」。
  // 代答在途时本人再点这条的按钮先挡住（见下面 reply），免得两边一起答、手点那次被当成已答收起卡片（复审 r2 P1）。
  // 没送到（超时、断线、serve 报错）且这一轮、这条连接都还在、卡片上还挂着：待答记录由 client 放回（这里再兜一次），按钮仍能手点重试，并单独报数（复审 r1 P1-1）。
  // 是否还在只看状态，不看错误文案（复审 r2 P2：服务端回的正文可能恰好带「已失效」「旧连接」）。
  async allowPendingForBypass() {
    const client = this.client, epoch = this.runtime?.epoch;
    let allowed = 0, failed = 0;
    for (const request of [...(this.runtime?.requests || [])]) {
      if (request?.method !== 'session/request_permission' || request.params?.toolCall?._meta?.qwenQuestions) continue;
      // 每项代答前复核：连接、会话代次都没变，档位也还是完全放行（代答之间有异步等待，别的入口可能已切回受限档，335 复审 P2）。
      if (!client || this.client !== client || this.runtime.epoch !== epoch || this.closed || this.options.permissionMode !== 'bypassPermissions') break;
      const asked = client.incoming?.get(request.id);
      const allow = (request.params?.options || []).find(o => o.kind === 'allow_once');
      if (!asked || !allow) continue;
      (this.autoAllowing ||= new Set()).add(request.id);
      try { await this.reply(request.id, { outcome: { outcome: 'selected', optionId: allow.optionId } }, epoch); allowed += 1; }
      catch {
        const live = this.client === client && this.runtime.epoch === epoch && !this.closed && !!this.active && !this.active.cancelling
          && this.active.turnId === request.params?.turnId && this.runtime.requests.some(r => r.id === request.id);
        if (live) { if (!client.incoming.has(request.id)) client.incoming.set(request.id, asked); failed += 1; }
      } finally { this.autoAllowing.delete(request.id); }
    }
    return { allowed, failed };
  }
  // 同步撤下卡片和待答记录。回复还在途时也要标记，避免稍后失败又恢复这条授权。
  expirePermission(requestId) {
    this.client.noteResolved('permission.replied', requestId.slice('permission:'.length));
    this.client.incoming.delete(requestId);
    this.apply({ type:'resolved', threadId:this.threadId, requestId });
    // 服务端通常随后就结束本轮。保留这条操作提示到下次发送，用户也可自行关闭。
    this.permissionExpiredNotice = true;
    this.emit('action-error', PERMISSION_EXPIRED_NOTICE);
  }
  // 同一条确认同一时刻只送一个回复（自动放行或本人手点、连点两下）：后到的那次在 client 里找不到待答记录，会被当成已答收起卡片，
  // 先到的那次若没送到就再也点不了（复审 r2 P1、r3 P1）。后到的直接挡回，界面在按钮旁显示这句。
  async reply(requestId, result, epoch) {
    if (this.replying?.has(requestId)) throw new Error(this.autoAllowing?.has(requestId) ? '这条确认正在按「完全放行」自动放行，请稍候' : '这条确认正在提交，请稍候');
    (this.replying ||= new Set()).add(requestId);
    const client = this.client;
    try { return await super.reply(requestId, result, epoch); }
    catch (error) {
      if (String(requestId).startsWith('permission:')) {
        if (error.code === 'PERMISSION_EXPIRED' && client && client === this.client && this.runtime.epoch === epoch
            && !this.closed && this.runtime.requests.some(r => r.id === requestId)) this.expirePermission(requestId);
        if (/^ACP 权限(?:请求已失效|来自旧连接)/.test(error.message)) throw new Error(PERMISSION_EXPIRED_NOTICE);
      }
      throw error;
    } finally { this.replying.delete(requestId); }
  }

  // 换权限档前收掉后台终端（见 setPermissionMode）。保温中且没在跑命令：自动收；否则要用户点过 closeTerminal 才收。
  // 「在跑命令」与自动收会话同一口径（复审 P1-2）：卡片代输入的斜杠命令（terminalCommandBusy）或终端里发起、共享 serve 正在跑的一轮（backgroundBusy）。
  async releaseTerminalForSwitch(closeTerminal) {
    if (!this.terminal && !this.terminalStarting) return false;
    const busy = !!(this.terminalCommandBusy || this.backgroundBusy());
    const welink = this.welinkHold();
    const idleWarm = !!this.terminal && !this.terminalStarting && !!this.terminalTimer && !busy && !welink;
    if (!closeTerminal && !idleWarm) {
      const running = (busy ? '，终端里还有命令在跑，关掉会中断它' : '') + (welink ? '，如果里面连着 WeLink，关掉后连接会断开' : '');
      throw Object.assign(new Error(`这个会话的后台终端正开着（终端里的 AI 按原来的权限执行${running}）：点「关掉后台终端并切换」一键处理`), { code: 'terminal-open' });
    }
    // 终端还在打开：等它开完（或失败）再关，免得关完又接上一个。
    if (this.terminalStarting) await Promise.resolve(this.terminalStarting).catch(() => null);
    // 终端里发起的一轮还在共享 serve 里跑：只杀终端进程停不下它，会按旧权限在后台无人可见地接着跑。先请 serve 停下这一轮，停不下就不切。
    if (busy && !this.active && this.client?.busyWithoutPrompt) {
      const stopped = await this.abortServeTurn();
      if (!stopped) throw Object.assign(new Error('终端里的命令没能停下，权限档没有改：请点「后台」在终端里先结束它，再切权限'), { code: 'terminal-abort-failed' });
    }
    // 只有真关掉了一个终端才报「已关掉」（启动失败、本来就没开成的不算，复审 P2-1）。
    const hadTerminal = !!this.terminal;
    this.closeTerminal({ quiet: true });
    if (this.terminal || this.terminalStarting) throw Object.assign(new Error('后台终端没能关掉，权限档没有改，请再试一次'), { code: 'terminal-close-failed' });
    return hadTerminal;
  }
  // 请求共享 serve 停下当前轮。返回成功只表示服务端接受了请求。
  async abortServeTurn() {
    const client = this.client;
    if (!client || client.closed || !client.sessionId || typeof client.call !== 'function') return false;
    try {
      const res = await client.call('POST', `/api/v2/session/${encodeURIComponent(client.sessionId)}/abort${client.query || ''}`, {}, 5000);
      return !!res && res.status >= 200 && res.status < 300;
    } catch { return false; }
  }

  // serve 的模型与思考强度都跟着每条消息走（thinking_config）；关掉 effort 开关时照旧明确报「暂不支持」，不假装切换成功。
  async configure({ model, effort, provider = '', configId, value, auto = false } = {}, starting = false) {
    // 恢复会话时 AcpSession 按保存的配置项回放 { configId:'effort', value }（acp-session.js 恢复 thought_level）：当作思考强度处理（审查 P1-2）。
    if (!effort && configId === 'effort' && typeof value === 'string' && value) effort = value;
    // #2993 R1 P1-2：登记进行中的模型切换，让用户切完立刻点「后台」时 attachTerminal 先等本次切换落定再决定复用还是重开。
    let finishModelSwitch = null;
    if (!starting && model) {
      let done;
      const inflight = new Promise(resolve => { done = resolve; });
      this.modelSwitchInFlight.add(inflight);
      finishModelSwitch = () => { this.modelSwitchInFlight.delete(inflight); done(); };
    }
    try {
    if (!starting) await this.start();
    if (model && this.active) throw new Error('请等待当前轮次结束后修改模型');
    if (effort && !this.liteParity?.effort) {
      if (!starting) throw new Error('卡片模式暂不支持切换思考强度，请用终端模式');
    } else if (effort) {
      // 思考强度随每条消息走（thinking_config），本轮进行中改也只影响下一条，不用等。
      const value = String(effort).toLowerCase();
      if (!liteCommands.EFFORT_VALUES.includes(value)) throw new Error(`思考强度只能是 ${liteCommands.EFFORT_VALUES.join(" / ")}`);
      this.effort = value;
      this.options.effort = value;
      this.applyEffort();
      if (!starting && !model && this.client && this.client.thinkingSupported == null) await this.client.checkThinking?.().catch(() => null);
    }
    let resolved = null;
    if (model) {
      // 中途换只拦空值、控制字符和超长：显示名可能带括号或线路前缀，交给 switchModel 按清单认，解析出的 id 在那里再校验。
      if (typeof model !== 'string' || !model.trim() || model.length > 164 || /[\x00-\x1f\x7f]/.test(model)) throw new Error('模型名称无效');
      if (starting) {
        // 建会话与中途换同一口径：显示名（GLM-5.3-Auto(Volcano-MaaS)、带线路前缀等）先按 serve 清单认成 id，认出后再按 id 严格校验。
        // 以前这里先拿只许字母数字 ._- 的规则卡原始显示名，带括号的模型一选就报「模型名称无效」、卡片回落终端（v5.6.80 起）。
        // _create 已按同一请求名认过（client.model 换成了 id、provider 已定）时不再重查。
        const client = this.client;
        // 换了模型又没明确给线路：线路按清单重新认（与以前一致），不沿用上一个模型的线路（审查 P1）。
        if (client.model !== model && !(client.provider && client.requestedModel === model)) {
          client.model = model; client.requestedModel = model; client.provider = String(provider || '').split('/')[0];
          await client._resolveProvider();
        }
        if (!require('./model-id').isSafeModelId(client.model)) throw new Error('模型名称无效');
        // 显示名写法（带括号、空格等）却没能按清单认出线路（清单这次没读到或没有这个模型）：明说，不悄悄按服务端默认模型发（审查 P1）。
        // 普通 id 写法认不出时照旧交给 serve 自己判（与以前一致）。
        if (!client.provider && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,163}$/.test(client.model)) {
          throw new Error(`CodeAgent 暂时无法确认选定的模型 ${model}，请刷新模型列表后重试`);
        }
      } else {
        // 会话中途换：以 serve 的模型清单为准，认不出就报错、保留原模型（core/codeagent-serve-client.js switchModel）。
        resolved = await this.client.switchModel(model, provider);
      }
      this.currentModel = this.client.model;
      this.options.model = this.client.model;
      this.options.provider = this.client.provider;
      // 启动时由 _start 统一查一次。中途切换由 switchModel 同步采用本次模型清单。
      // 中途换成功（卡片里打 /model、下拉切换都走这里）：模型和线路成对报给会话管理写回档案，
      // 以前只有下拉切换写回，卡片 /model 换的模型在重建会话时丢回旧模型（#2997）。
      // 会话管理自动替换（auto）自己存档，不当成用户选择报出。
      if (resolved && !auto) this.emit('model-changed', { model: this.client.model, provider: resolved.provider || this.client.provider,
        providerLabel: resolved.providerLabel || '', displayName: resolved.label || this.client.model });
    }
    // #2993：卡片切模型后，离开后台正在保温且空闲的旧终端立刻收掉（同 setPermissionMode 闲置保温口径），
    // 下次点「后台」按新模型重开；若终端正被看着或正忙，留给 detachTerminal / attachTerminal 比对启动配置后按需重启。
    let terminalClosed = false;
    if (!starting && model && this.terminal && !this.terminalStarting && !!this.terminalTimer
        && !this.terminalKeepBusy() && this.terminalConfigStale()) {
      this.closeTerminal();
      terminalClosed = true;
    }
    if (!this.bootstrapping) this.emit('bound', { threadId: this.threadId, model: this.currentModel, configOptions: this.liteParity?.effort ? liteCommands.effortConfigOptions(this.effort) : [] });
    this.persist();
    return { ok: true, modelId: this.currentModel, displayName: resolved?.label || this.currentModel, effort: this.liteParity?.effort ? this.effort : null, appliesOn: 'next-turn',
      ...(terminalClosed ? { terminalClosed: true } : {}),
      ...(resolved ? { provider: resolved.provider, providerLabel: resolved.providerLabel, matchKind: resolved.kind } : {}) };
    } finally {
      finishModelSwitch?.();
    }
  }

  // 在真实终端里已经答过的权限或提问，卡片上的按钮要同步收起。
  resolveElsewhere(requestId) {
    const request = this.runtime.requests?.find(r => String(r.id).endsWith(':' + requestId));
    if (!request) return;
    this.client?.incoming.delete(request.id);
    this.apply({ type: 'resolved', threadId: this.threadId, requestId: request.id });
  }

  // loss：这是第几次断流（serve 退出等整条连接断开时为 0）。
  async recover(client, error, loss = 0) {
    // 群聊「正在恢复」标记：任何不进入下面重连循环的提前返回都要清掉，免得群聊一直当它在恢复（审查 P0-1）。
    // 正在重连（recovering）时由那一次的 finally 清。
    const release = () => {
      if (!this.groupRecoveryPending || this.recovering) return;
      this.groupRecoveryPending = false;
      this.emit('group-recovery');
    };
    if (this.closed || this.client !== client || this.fellBack || this.startCancelledClient === client) { release(); return; }
    // 卡片成员：这一轮进行中事件流断了，断开期间的权限请求可能没送到守卫（这一轮会挂在等确认上，或结果无从核对）。
    // 宁可不赌：改用终端方式继续（终端有 hook 守卫），并叫醒负责人；不记 serve 故障冷却。空闲时断线照常自动重连。
    // 断线不论有没有在途轮次都改回终端：断开期间接上的终端里也可能有操作，权限请求与执行结果都可能没送到守卫。
    // 例外：serve 进程已经退出（被杀、崩溃）——旧进程不可能再执行任何工具，没有守卫盲区；照常起新 serve 接回原对话、
    // 按会话记录（群聊按用户消息 uuid）收尾这一轮，新连接上的工具照样经过守卫（审查 P0-1）。
    // 守卫已判这条 serve 不安全、正在或等着改回终端（ungated-tool、deny-drift 等）：serve 退出也不重连回去（复核 bc52d0786 edge_3）。
    // 等着「重试 / 强制切换」的、原 serve 已确认退出：没有谁还能接着跑，直接完成改回终端；其余交给正在进行的改道。
    if (typeof this.options.permissionGate === 'function' && (this.guardSwitching || this.guardReleased || this.guardPendingSwitch)) {
      const pending = this.guardPendingSwitch;
      if (pending && !this.guardSwitching && client.closed && this.serveExited(error)) {
        void this.guardFallback(pending.reason, pending.guardReason).finally(release);
      } else release();
      return;
    }
    if (typeof this.options.permissionGate === 'function' && !this.host?.remote && !(client.closed && this.serveExited(error))) {
      // 单飞（复核 e21639fc3 P1-1）：同一次断开只确认一次。交棒给「serve 已退出」的重连时不清恢复标记，由那次重连的 finally 清（P1-2）。
      if (this.guardDisconnecting) return;
      const run = this.guardDisconnect(client)
        .then(handoff => { if (!handoff) release(); }, () => release())
        .finally(() => { if (this.guardDisconnecting === run) this.guardDisconnecting = null; });
      this.guardDisconnecting = run;
      return;
    }
    // 正在重订时再断线也必须记下，不能让 recovering 守卫吞掉；那一次已走出重连循环（正在收尾）时，由它的 finally 再起一次。
    // 这次断流已经由正在进行（或刚结束）的重连接好了，通知只是晚到：再重订一次会掐掉好的事件流，
    // 空档里的正文和「答完」都会丢，还白占一次重连次数（2026-12-23 R-06 偶发失败查出）。
    if (loss && loss <= (client.healedLoss || 0)) { release(); return; }
    if (this.recovering) {
      this.recoveryAgain = true;
      // 整条连接断开（loss 为 0）的通知不能被晚到的断流通知盖掉：它要走完整重连。
      if (loss === 0 || this.pendingRecover?.loss !== 0) this.pendingRecover = { client, error, loss };
      return;
    }
    this.recovering = true;
    // 重连期间一律算「正在恢复」：前面交棒过来的路径可能已经清过标记（复核 e21639fc3 P1-2）。
    if (!this.groupRecoveryPending) { this.groupRecoveryPending = true; this.emit('group-recovery'); }
    // 断线恢复每一步留一行主日志（2026-11-28 黄区：共享 serve 被结束后没恢复，日志里只有「send threw: ACP 未连接」，无从定位）。
    const trace = step => console.warn(`[codeagent-serve] ${String(this.id || '').slice(0, 8)} recover ${step}`);
    trace(`start: ${error?.message || error} active=${!!this.active} clientClosed=${!!client.closed}`);
    const fallBack = reason => {
      if (this.fellBack) return;
      trace(`fallback: ${reason}`);
      if (this.host?.remote) { this.remoteLost(reason); return; }
      this.fellBack = true;
      serveFallback.recordFailure(this.host?.configDir, reason);
      this.emit('serve-fallback', { reason, phase: 'runtime', hasThread: !!this.threadId, pendingPrompts: this._snapshotPendingPrompts() });
    };
    try {
      do {
        this.recoveryAgain = false;
        // 重连途中整条连接也断了：按那次的原因判断是不是 serve 退出。
        if (this.pendingRecover?.loss === 0) error = this.pendingRecover.error;
        this.pendingRecover = null;
        const now = Date.now();
        this.failures = [...this.failures.filter(at => now - at < RECOVER_WINDOW_MS), now];
        if (this.failures.length > RECOVER_MAX) {
          if (this.active) client.markUnknown();
          else fallBack(error.message);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, this.options.recoverDelayMs ?? RECOVER_DELAY_MS));
        if (this.closed || this.client !== client) return;
        if (client.closed) {
          // 等待期间整条连接断了（停止超时、serve 退出）：按那次的原因处理，不按最初的断流原因。
          error = client.closeError || error;
          this.pendingRecover = null; // 这次断开由本轮处理完，收尾时不再为它另起一次
          this.closeTerminal();
          // serve 进程已经没了（宿主报退出，不是请求超时或事件流断开）：这一轮不可能再从它收到终态。
          // 以前执行中只提示、不重连，会话停在「执行中 + 未连接」，之后每一句都报「ACP 未连接」，点「重发」也一样
          // （2026-11-28 黄区 F05-3，3 分钟不恢复）。现在这一轮照样记结果不明（不自动重发），同时起新 serve 接上同一个对话。
          // 远程主机自动重连成功（远端换了一代 serve）：同样算「serve 已退出」，生成中也要重新接上，不能停在「结果不明」不动。
          const serveGone = this.serveExited(error);
          if (this.active && !serveGone && !this.active.cancelling) {
            this.notice(INTERRUPTED);
            return;
          }
          const hadActive = !!this.active;
          const oldTurnId = this.active?.turnId;
          const recoveringGroupTurn = serveGone && this.history.get(oldTurnId)?.requireTranscriptIdentity === true;
          if (hadActive) { clearTimeout(this.active.timer); clearTimeout(this.active.cancelTimer); }
          // 「已重新接上」只在真接上之后说（审查 P1-3：以前先说再连，连不上回退终端时前后矛盾）；连不上由 fallBack 说明改回终端。
          // 仅 serve 退出时按记录收尾。停止期间断线，原轮可能还在执行，保留结果不明。
          const retryStop = !serveGone && this.active?.cancelling && error?.cancelTimedOut;
          const oldThreadId = this.threadId;
          this.resumeReason = serveGone ? 'serve-exit' : 'disconnect';
          // 重连会先公布 connected，再返回到这里。提前拦住这段时间发来的下一句。
          let releaseStop;
          if (retryStop) this.retryStop = new Promise(resolve => { releaseStop = resolve; });
          try {
            await this.reconnect(); trace('reconnected');
            // 断线重连后接回的新连接：之后群聊轮按「答完」收尾前先按会话记录核对回答，核对上一轮后解除（负责人 #946 底线）。
            if (this.client) this.client.verifyAnswers = true;
            // 仅停止超时且接回同一会话时补发一次，避免误停其他轮次。
            if (retryStop && !this.active && oldThreadId && this.threadId === oldThreadId) {
              await this.abortServeTurn();
            }
            if (recoveringGroupTurn) {
              const stop = new AbortController();
              const done = Promise.resolve().then(() => this.settleRecoveredGroupTurn(oldTurnId, stop.signal));
              this.groupRecoveryRecord = { turnId: oldTurnId, stop, done };
              try { await done; }
              finally { this.groupRecoveryRecord = null; }
            }
            // 远程：重新接上就清零断线计数，下一次断线从头算（以前一次断线记两次，5 分钟内第二次断就误进终态）。
            if (this.host?.remote) { this.failures = []; this.remoteServeReplaced = false; }
          }
          catch (recoverError) { fallBack(recoverError.message); return; }
          finally {
            this.resumeReason = null;
            if (releaseStop) { this.retryStop = null; releaseStop(); }
          }
          if (recoveringGroupTurn && this.history.get(oldTurnId)?.status === 'completed') {
            const outcome = await this.readOutcome(oldTurnId);
            if (!this.closed && outcome?.clientSubmissionId) this.lifecycle('turn-complete', outcome);
            return;
          }
          if (this.active && this.active.turnId !== oldTurnId) return;
          if (serveGone && hadActive && (recoveringGroupTurn || this.liteParity.quietResume) && this.runtime.submission?.status !== 'unknown') {
            // 非群聊照 main（lastTurnError：已按记录补齐的说「已补齐」）；群聊按原轮次的错误（审查 P0-3）。
            const message = (recoveringGroupTurn ? this.history.get(oldTurnId)?.error : lastTurnError(this)) || SERVE_EXIT_INTERRUPTED;
            this.turnNotices.add(message);
            this.emit('action-error', message);
          } else if (hadActive && (serveGone || this.runtime.submission?.status === 'unknown')) {
            // reconnect 已把 active 清空，notice() 不会再记进本轮提示：这里显式记下，用户点「已核对，继续」时一并收起。
            const message = serveGone
              ? 'CodeAgent 后台服务退出了，这一轮结果不明（没有自动重发）；已重新接上，请核对后再继续。'
              : '停止请求尚未得到 CodeAgent 确认，已重新接上原对话。任务可能仍在执行，请先核对会话记录。';
            this.turnNotices.add(message);
            this.emit('action-error', message);
          }
          return;
        }
        trace(`resubscribe try=${this.failures.length}`);
        // 远程主机正在自动重连 ssh：等它有结果再重订，不把重连期间的连不上算成失败次数。
        if (this.host?.remote && this.host.starting) {
          await this.host.starting.catch(() => {});
          if (this.closed || this.client !== client) return;
          // 重连成功时旧连接已被关掉：不再对它重订（必然失败、还会多记一次断线），直接回到循环顶走「重新接上原对话」。
          if (client.closed) { this.failures.pop(); this.recoveryAgain = true; continue; }
        }
        try {
          await client.resubscribe();
          // 给 close/error 回调机会，检查仍是同一条存活订阅。
          await new Promise(resolve => setImmediate(resolve));
          if (this.closed || this.client !== client) return;
          // 事件流此刻是通的：之前记下的断流都已接好，不再多订一次；整条连接断开（loss 为 0）的照旧再走一轮。
          if (!client.sse || client.closed || this.pendingRecover?.loss === 0) { this.recoveryAgain = true; continue; }
          client.healedLoss = client.streamLosses || 0;
          this.recoveryAgain = false; this.pendingRecover = null;
          this.serveTrace('stream-restored', { active: !!this.active, reason: 'resubscribe' });
          if (!this.active) this.backfillTranscriptTurns('stream-restored');
          if (this.active) {
            // 已自动接上：只在状态行写一句（12-07 起不再当报错弹出，原文留后台记录）；答完时随状态行一起收起。
            // 等重连的空档里新发的一轮自己订好了流、从没断过：不挂这句，也不用核对记录。
            const cut = this.active.transportCut || client.pending?.cutAt;
            if (cut) this.backstage?.note?.(this.label, RECONNECTED_NOTICE);
            // 接上得比「结果不明」期限还晚：已判结果不明就不再挂，免得和「结果待核对」并排（同 turn-alive）。
            if (cut && this.runtime.submission?.status !== 'unknown') this.publishLite({ liteLink: { state: 'reconnected', since: Date.now() } });
            // 终态可能落在断开的空档里：马上按 CodeAgent 会话记录核对一次，答完了就直接收尾；还在进行就撤掉「结果不明」计时。
            if (cut) void client.reconcileNow?.();
          }
        } catch (recoverError) { trace(`resubscribe failed: ${recoverError?.message || recoverError}`); error = recoverError; this.recoveryAgain = true; }
      } while (this.recoveryAgain);
    } finally {
      this.recovering = false;
      this.groupRecoveryPending = false;
      this.emit('group-recovery');
      const again = this.pendingRecover;
      this.pendingRecover = null;
      if (again && !this.closed && this.client === again.client) {
        this.groupRecoveryPending = true;
        this.emit('group-recovery');
        setTimeout(() => this.recover(again.client, again.error, again.loss), 0);
      }
    }
  }

  // 守卫成员的事件流断了：先确认 serve 是不是被杀了（真机按进程号杀 serve 时，事件流断开先到、宿主报退出后到，
  // 真机 G3：以前一律当「serve 还活着」改回终端，空闲成员之后的群发卡在改道上永远送不到）。
  // serve 已经连不上：等宿主报退出（最多 SERVE_EXIT_WAIT_MS），宿主一报退出，连接即按「serve 已退出」重连、起新 serve，
  // 新连接上的工具照样经过守卫；serve 还在应答、或等不到宿主报退出：照守卫规则改回终端。
  // 返回 true 表示已交棒给「serve 已退出」的重连（恢复标记由那次重连收尾）。
  // 等待期间别的守卫路径已在改道（越过、自检失败等）：不再重复改道、不覆盖它的原因（复核 e21639fc3 P1-1）。
  async guardDisconnect(client) {
    const host = this.host;
    const guardBusy = () => this.guardSwitching || this.guardReleased || this.guardPendingSwitch || this.fellBack;
    const handedOff = () => client.closed && this.serveExited();
    if (host?.port && !client.closed) {
      const probe = await require('./codeagent-serve').request(host.port, host.token, require('./codeagent-serve').HEALTH_PATH, { timeoutMs: 1500 });
      if (!probe.status) {
        const end = Date.now() + (this.options.serveExitWaitMs ?? SERVE_EXIT_WAIT_MS);
        while (!client.closed && !this.closed && this.client === client && !guardBusy() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
        if (client.closed || this.closed || this.client !== client) return handedOff();
      }
    }
    if (handedOff()) return true;
    if (this.closed || this.client !== client || guardBusy()) return false;
    await this.guardFallback('和 CodeAgent 后台的连接在这一轮进行中断了，断开期间的操作没法确认都经过了守卫，已改用终端方式继续（终端方式有守卫）', 'disconnect');
  }

  // serve 进程已经没了（宿主报退出、宿主不在运行，或远端换了一代 serve），不是请求超时或事件流断开。
  serveExited(error) {
    return /serve 已退出/.test(String(error?.message || '')) || (!!this.host && 'running' in this.host && !this.host.running)
      || (!!this.host?.remote && this.remoteServeReplaced === true);
  }

  async reconcile() {
    await this.client?.reconcileNow?.();
    return super.reconcile();
  }

  // 卡片空闲时，后台（同一对话的终端、外部提问）在事件流断开期间答完的轮次（断流复现 c1/c2/d）：按会话记录补进卡片，只补不重发。
  // 事件流重订成功后、接回会话（休眠唤醒、Hub 重启）后各核一次；卡片自己有一轮在答时不动（那一轮自己按记录收尾）。
  backfillTranscriptTurns(reason) {
    const client = this.client;
    if (!client || this.closed || this.active || this.host?.remote) return 0;
    let added = 0;
    try {
      const file = client.locateTranscript?.();
      if (!file) return 0;
      const fs = require('node:fs');
      const size = fs.statSync(file).size;
      const start = Math.max(0, size - BACKFILL_TAIL_BYTES);
      const fd = fs.openSync(file, 'r');
      let text;
      try { const buffer = Buffer.alloc(size - start); fs.readSync(fd, buffer, 0, buffer.length, start); text = buffer.toString('utf8'); }
      finally { fs.closeSync(fd); }
      const lines = text.split(/\r?\n/);
      if (start > 0) lines.shift();
      const prior = this.replayImport;
      // 卡片最后一轮必须在记录里对上才补（宁缺勿错：对位不全时不把整段尾部当新轮次，R21 P1-2）。
      const replay = transcriptReplayLog(lines);
      added = this.importReplayTurns(replay, { requireLast: true });
      const result = this.replayImport;
      if (prior !== undefined) this.replayImport = prior;
      this.serveTrace('backfill', { reason, added, state: result?.state || '' });
      if (added) {
        this.contentRevision = (this.contentRevision || 0) + 1; this.emit('items');
        // 补进来的轮次已答完：后台那一轮的空闲事件多半落在断流空档里，忙标记跟着撤掉（R21 P1-6）。
        if (client.busyWithoutPrompt && !client.pending && !replay.tailOpen) client.busyWithoutPrompt = false;
      }
    } catch (error) { this.serveTrace('backfill', { reason, error: String(error?.message || error).slice(0, 80) }); }
    return added;
  }
  // 卡片没跟上后台（#3050/#2912）：输入框状态行显示「卡片没跟上后台」+「重新接上」（core/session-status-summary.js）。
  setCardBehind(info) {
    this.publishLite({ cardBehind: info ? { why: String(info.why || ''), at: Number(info.at) || Date.now() } : null });
  }
  // 「重新接上」：只动这一个会话，记录不丢、不重发。后台有过硬门槛的候选编号就改绑它（用户确认）；没有就按原号重连一次。
  async rejoinBackstage() {
    const client = this.client;
    if (!client || this.closed) return { ok: false, message: '卡片还没连上后台' };
    this.serveTrace('rejoin-click', { reason: this.runtime.cardBehind?.why || '' });
    // 只按服务端证明改绑（R19 P0：不按「同目录有正文」去接别的卡片）；证明不了且不在答时，按原号重连这一个会话。
    if (await client.probeRebind(null, 'user').catch(() => false)) return { ok: true, rebound: true };
    if (this.active) return { ok: false, message: '后台还没确认这是同一段对话，这一轮也还在进行；等它结束后再点「重新接上」' };
    this.serveTrace('rejoin-reconnect', { reason: 'user' });
    await this.reconnect();
    return { ok: true, rebound: false };
  }
  // serve 认的工作目录：本机会话换成真实长路径；远程会话是服务器上的路径，原样给。
  serveDir() { return this.host?.remote ? String(this.options.cwd || '') : canonicalDir(this.options.cwd); }
  apply(event) {
    // 自动重连已耗尽。旧连接随后再报一次断开时，保留最终提示中的重新连接入口。
    if (event.type === 'disconnect' && this.remoteLostMessage) event = { ...event, reason: this.remoteLostMessage };
    return super.apply(event);
  }
  // 远程连接断了且自动重连也没接上：不回落本机终端（本机没有那个目录），会话进「连接已断开」终态，
  // 输入框状态行给「核对连接」（重建会话、重新拨 ssh、接回原对话）。这一轮按结果不明收起，不自动重发。
  remoteLost(reason) {
    if (this.closed || this.fellBack) return;
    this.fellBack = true;
    this.fallbackReason = reason;
    this.remoteLostReason = reason;
    console.warn(`[codeagent-remote] ${String(this.id || '').slice(0, 8)} ${reason}`);
    const message = `${reason}。点「核对连接」重新连接（会接回原对话，不会自动重发）。`;
    this.remoteLostMessage = message;
    try {
      if (this.active) {
        const active = this.active;
        clearTimeout(active.timer);
        clearTimeout(active.cancelTimer);
        active.reject(new Error(message));
        this.active = null;
        if (active.id && this.runtime.submission?.id === active.id) {
          this.apply({ type: 'submission', submission: { ...this.runtime.submission, status: 'unknown', error: message } });
        }
      }
      this.apply({ type: 'disconnect', reason: message });
      this.promptQueue?.hold?.(message);
      this.persist();
    } catch (error) { console.warn('[codeagent-remote] 记录断开状态失败：' + error.message); }
    this.emit('action-error', message);
    this.emit('remote-lost', { reason });
  }
  terminalArgs(serverUrl = this.host.url) {
    const { host, options } = this;
    let args = ['--disable-update', '--skip-safe-check',
      ...(options.model ? ['--model', options.model] : []), ...(options.provider ? ['--provider', options.provider] : []),
      ...(options.permissionMode ? ['--permission-mode', options.permissionMode] : []),
      '--server-url', serverUrl, '--server-token', host.token, '--server-dir', this.serveDir(), '--resume', this.threadId];
    const command = options.command || host?.command || '';
    if (command && options.permissionMode) {
      try {
        const caps = require('./codeagent-capabilities');
        const help = caps.readHelp(command);
        const unsupportedFlags = caps.unsupportedFlagsFor?.(command) || null;
        if (help || unsupportedFlags) {
          ({ args } = caps.adaptPermissionArgs(args, help, options.permissionMode, { unsupportedFlags }));
        }
      } catch { /* 读不到能力缓存时保持原参数 */ }
    }
    return args;
  }
  // 后台终端连 serve 走本机转发口（core/codeagent-tui-guard.js）：拦下 TUI 拆实例（instance/dispose）的请求，卡片事件流不被切断。
  // 退路开关 liteParity.tuiDisposeGuard=false 时直连；转发口起不来也直连（旧行为），只记一行，不影响打开终端。
  async tuiServerUrl() {
    // 两次机会：等转发口起来的空档里 serve 换了地址（重连到新进程）或转发口被关了，就按新地址再开一次（审查 r2）。
    for (let attempt = 0; attempt < 2; attempt++) {
      const target = this.host?.url;
      // 卡片成员（有成员守卫）的后台终端一律走转发口，并锁住权限档：终端里 Shift+Tab 切到完全放行也不会让 serve 不发请求（复审五 P1-2）。
      const lockPermissionMode = typeof this.options.permissionGate === 'function';
      if (!target || (!this.liteParity?.tuiDisposeGuard && !lockPermissionMode)) return target;
      let origin = '';
      try { origin = new URL(target).origin; } catch { return target; }
      if (this.tuiGuard && this.tuiGuard.target === origin) return this.tuiGuard.url;
      this.closeTuiGuard();
      let guard;
      try {
        guard = await require('./codeagent-tui-guard').startTuiGuard({ target, onEvent: event => this.onTuiGuardEvent(event), lockPermissionMode });
      } catch (error) {
        this.serveTrace('tui-guard-failed', { error: String(error?.message || error).slice(0, 80) });
        return target;
      }
      if (this.closed) { guard.close(); return target; }
      if (this.host?.url !== target) { guard.close(); continue; }
      this.closeTuiGuard();
      this.tuiGuard = guard;
      return guard.url;
    }
    return this.host?.url;
  }
  // 拆实例请求一律拦下、不补发（2026-12-07 审查 r2）：补发时同一 serve 上别的卡片可能正在长时间等工具、或还有后台任务没跑完，
  // 一拆就是原事故（那一轮之后的事件再也到不了卡片），还会给同目录每张卡记一次断线、累计到上限会退回终端。
  // 黄区实证 3 次终端拆实例都紧跟在一次停止之后，是停止后的清理，停止本身照常转发、照样生效。
  // 终端里改配置（MCP、权限等）若要靠拆实例才生效，会等 CodeAgent 后台重启后生效——拦下时在后台记录里写明。
  onTuiGuardEvent(event = {}) {
    if (event.type === 'abort') { this.tuiAbortAt = Date.now(); this.serveTrace('tui-abort', { active: !!this.active }); return; }
    if (event.type === 'permission-locked') {
      this.serveTrace('tui-permission-locked', { path: event.path });
      this.backstage?.note?.(this.label, '后台终端里切到的权限档不会生效：这名成员已按「全部权限」运行（Hub 守卫自动批准，红线除外），已按默认档发出');
      return;
    }
    if (event.type === 'dispose-blocked') {
      const afterStop = this.tuiAbortAt && Date.now() - this.tuiAbortAt < 60_000;
      this.serveTrace('tui-dispose-blocked', { path: event.path, active: !!this.active, afterStop: !!afterStop });
      this.backstage?.note?.(this.label, afterStop
        ? '后台终端停止后请求重置 CodeAgent 实例，已拦下：卡片和终端继续共用同一个后台，卡片的连接不受影响'
        : '后台终端请求重置 CodeAgent 实例，已拦下，免得切断卡片的连接；如果刚在终端里改了 MCP、权限等设置，可能要等 CodeAgent 后台重启后才生效');
    }
  }
  closeTuiGuard() {
    const guard = this.tuiGuard;
    this.tuiGuard = null;
    try { guard?.close(); } catch { /* 已关 */ }
  }
  terminalLaunchSnapshot() {
    return {
      model: String(this.options.model || ''),
      provider: String(this.options.provider || ''),
      permissionMode: String(this.options.permissionMode || ''),
      // 对话号也算启动配置：卡片改绑新号后，保温中的旧号终端算过期，下次点「后台」按新号重开（R21 P1-5）。
      threadId: String(this.threadId || ''),
    };
  }
  terminalConfigStale() {
    const launched = this.terminalLaunchConfig;
    if (!launched) return false;
    const current = this.terminalLaunchSnapshot();
    return launched.model !== current.model
      || launched.provider !== current.provider
      || launched.permissionMode !== current.permissionMode
      || (launched.threadId !== undefined && !!current.threadId && launched.threadId !== current.threadId);
  }
  terminalBusyForReplace({ ignoreCommandLock = false, now = Date.now() } = {}) {
    if (this.closed) return false;
    try {
      if (!ignoreCommandLock && this.terminalCommandBusy === true) return true;
      const client = this.client;
      const serveGone = !!this.host && 'running' in this.host && !this.host.running;
      if (client && !client.closed && !serveGone && client.busyWithoutPrompt) {
        const last = Math.max(Number(client.lastEventAt) || 0, Number(client.busySetAt) || 0);
        if (last > 0 && now - last < BACKGROUND_BUSY_MAX_QUIET_MS) return true;
      }
      if (this.turnInFlight() !== true) return false;
      if (this.turnStuck() !== true) return true;
      const last = Math.max(Number(client?.lastEventAt) || 0, Number(client?.pending?.lastEventAt) || 0, Number(this.active?.at) || 0, Number(this.runtime?.startedAt) || 0);
      return last > 0 && now - last < BACKGROUND_BUSY_MAX_QUIET_MS;
    } catch { return false; }
  }
  async attachTerminal({ cols, rows, replacingForCommand = false } = {}) {
    if (cols) this.cols = cols;
    if (rows) this.rows = rows;
    this.detachAfterOpen = null;
    const busyForReplace = () => this.terminalBusyForReplace({ ignoreCommandLock: replacingForCommand });
    // #2993 R1 P1-2：先等正在进行的卡片模型切换完成，再取消保活计时并决定复用或重开，避免切换未回包前抢先复用旧模型终端。
    if (this.modelSwitchInFlight.size > 0) {
      const detachBefore = this.detachSeq;
      while (this.modelSwitchInFlight.size > 0) {
        await Promise.allSettled([...this.modelSwitchInFlight]);
        if (this.closed) return { ok: false, message: '会话已关闭' };
      }
      // 等待模型切换期间用户已切回卡片（调用了 detachTerminal）：不再为无人观看的后台重开终端。
      if (this.detachSeq !== detachBefore) {
        return { ok: true, reused: false, cancelled: true };
      }
    }
    clearTimeout(this.terminalTimer);
    this.terminalTimer = null;
    this.detachAfterOpen = null;
    while (this.terminalStarting) {
      const result = await this.terminalStarting;
      if (this.closed) return result;
      if (!this.terminal) {
        if (this.terminalStarting) continue;
        return result;
      }
      if (!this.terminalConfigStale() || busyForReplace()) return result;
      if (this.terminalTimer || this.detachAfterOpen) {
        this.closeTerminal();
        return { ok: true, reused: false, closedStale: true };
      }
      this.closeTerminal();
      break;
    }
    if (this.terminal) {
      // 卡片已改绑新对话号、旧号终端这会儿关不掉（正在答）：不把旧号终端当本会话的后台交出去（R22 P1-4）。
      const launchedId = this.terminalLaunchConfig?.threadId;
      if (launchedId && this.threadId && launchedId !== this.threadId && busyForReplace()) {
        return { ok: false, message: '卡片刚接到新的对话号，这一轮答完后再打开「后台」' };
      }
      // 连着 WeLink 时不为换模型重开终端（一重开连接就断）；换了对话号的旧终端已经不能用，只能重开，由 closeTerminal 说明连接断了。
      const keepForWelink = this.welinkHold() && !this.terminalThreadStale();
      if (this.terminalConfigStale() && !busyForReplace() && !keepForWelink) {
        this.closeTerminal();
      } else {
        if (keepForWelink && this.terminalConfigStale() && !busyForReplace() && this.welinkKeepNoticed !== this.terminal) {
          this.welinkKeepNoticed = this.terminal; // 每个终端只说一次
          this.notice(WELINK_KEPT_NOTICE);
        }
        if (!this.stopBypassWatch) this.watchTerminal(this.terminal);
        try { this.terminal.resize(this.cols, this.rows); this.terminalScreen?.resize(this.cols, this.rows); } catch { /* 正在退出 */ }
        return { ok: true, reused: true };
      }
    }
    this.terminalStarting ||= this._openTerminal().finally(() => { this.terminalStarting = null; });
    return this.terminalStarting;
  }
  async _openTerminal() {
    await this.start();
    if (!this.threadId || this.runtime.connection !== 'connected') throw new Error('CodeAgent 尚未连接');
    const startedAt = Date.now();
    // 远程会话的记录在服务器上：本机终端 --resume 找不到就只剩一行英文报错（反馈 #3078）。查过确实没有才不启动；有记录或查不准照旧打开。
    if (this.host?.remote && await this.remoteTranscriptMissing()) return { ok: false, notice: true, message: REMOTE_TERMINAL_NOTICE };
    let serverUrl = await this.tuiServerUrl();
    if (this.closed) { this.closeTuiGuard(); throw new Error('会话已关闭'); }
    // 等转发口的空档里转发口被关了（关终端等）：重开一个，免得终端连到已关的端口（审查 r1）。
    if (serverUrl !== this.host?.url && this.tuiGuard?.url !== serverUrl) serverUrl = await this.tuiServerUrl();
    if (this.closed) { this.closeTuiGuard(); throw new Error('会话已关闭'); }
    // 终端的工作目录也要用真实长路径，否则 CodeAgent 会认为会话属于别的目录并弹确认。
    // 远程会话：工作目录在服务器上，本机终端进程放在本机目录里起（工具调用都在远端 serve 执行）。
    const launchConfig = this.terminalLaunchSnapshot();
    const args = this.terminalArgs(serverUrl);
    // 后台终端带 --model 会把卡片模型写进账号默认模型：启动前记原值，终端进程真正退出时按条件写回（core/codeagent-terminal-model-restore.js）。
    const modelRestore = require('./codeagent-terminal-model-restore');
    let modelTag = '';
    try {
      if (!this.host?.remote) modelTag = modelRestore.begin({ dataDir: this.host?.dataDir || require('./data-dir').getHubDataDir(),
        configDir: this.host?.configDir, model: this.options.model, provider: this.options.provider });
    } catch (error) { console.warn('[codeagent-remote] 记默认模型原值失败：' + error.message); }
    const releaseModel = () => {
      if (!modelTag) return;
      const tag = modelTag; modelTag = '';
      try { modelRestore.end({ dataDir: this.host?.dataDir || require('./data-dir').getHubDataDir(), tag }); }
      catch (error) { console.warn('[codeagent-remote] 写回默认模型失败：' + error.message); }
    };
    let term;
    try {
      term = this.options.spawnTerminal({ args, cols: this.cols, rows: this.rows, cwd: this.host?.remote ? (this.options.localCwd || require('node:os').homedir()) : canonicalDir(this.options.cwd) });
    } catch (error) {
      // 终端进程起不来就没有退出回调：这次开的转发口当场关掉，不留到会话关闭（2026-12-07 审查 P1）。
      releaseModel();
      this.closeTuiGuard();
      throw error;
    }
    term.onExit(releaseModel); // 起来就先挂上：后面任何一步抛错也不会漏掉写回（审查 P2）
    this.terminal = term;
    this.terminalOpenedAt = Date.now();
    this.terminalTyped = this.terminalHintStyle = null;
    const screen = this.trackTerminalScreen(term);
    this.terminalLaunchConfig = launchConfig;
    // 信任框代点只认本来就带 --skip-safe-check 起的终端；每个终端只代点一次（watchTerminal）。
    this.terminalSkipSafeCheck = Array.isArray(args) && args.includes('--skip-safe-check');
    this.terminalUserKeyAt = 0;
    this.watchTerminalTrust(term);
    this.watchTerminal(term);
    this.emit('data', '\x1bc');
    term.onData(data => { screen.write(data); if (this.terminal === term) this.emit('data', data); });
    term.onExit(() => {
      if (this.terminal !== term) return;
      const held = this.welinkHold();
      this.stopTerminalWatch();
      this.stopTerminalTrust();
      this.terminal = null;
      this.terminalLaunchConfig = null;
      this.closeTuiGuard();
      this.terminalGone(held);
    });
    // 终端还在连接时用户已经切回卡片：开好后照常进入保温倒计时，不留常驻进程。
    if (this.detachAfterOpen) { const delayMs = this.detachAfterOpen.delayMs; this.detachAfterOpen = null; this.detachTerminal({ delayMs }); }
    return { ok: true, reused: false, ms: Date.now() - startedAt };
  }
  async remoteTranscriptMissing() {
    try {
      const { hasLocalTranscript } = require('./codeagent-transcript-dirs');
      const own = this.options.terminalConfigDir ? [require('node:path').join(this.options.terminalConfigDir, 'projects')] : [];
      const roots = this.options.localTranscriptRoots || require('./claude-transcript-locator').codeAgentProjectRoots(undefined, { all: true });
      return await hasLocalTranscript(this.threadId, [...own, ...roots]) === false;
    } catch { return false; }
  }
  detachTerminal({ delayMs = TERMINAL_KEEP_MS } = {}) {
    this.detachSeq += 1;
    this.stopTerminalWatch();
    if (!this.terminal) { if (this.terminalStarting) this.detachAfterOpen = { delayMs }; return; }
    // 离开后台时若启动模型/线路/权限已过期且空闲，直接收掉不再保温 3 分钟（#2993）。
    if (this.terminalConfigStale() && !this.terminalKeepBusy()) { this.closeTerminal(); return; }
    clearTimeout(this.terminalTimer);
    // 到点时这个会话还在跑（卡片发的这一轮、后台终端里打的提问或代输入的命令）：不收，顺延一个保温期，答完后再按保温期关。
    // 以前只顺延斜杠命令（审查 P1-5），卡片在跑时用户点过「后台」再切走，3 分钟后终端被关、回来要重开，真机上还会打断这一轮（#2874）。
    this.terminalTimer = setTimeout(() => (this.terminalKeepBusy() ? this.detachTerminal({ delayMs }) : this.closeTerminal()), delayMs);
    this.terminalTimer.unref?.();
  }
  // 后台终端保温到期时算不算「还在跑」（#2874）：卡片这一轮在途、终端里代输入的命令在跑（自带 2 分钟超时）、服务端报这个会话忙。
  // 标记可能卡住的两种（审查 P1）：服务端忙标记漏了空闲事件、这一轮结果不明 / 断线收不到终态——都按最近一次事件算，
  // 30 分钟（BACKGROUND_BUSY_MAX_QUIET_MS）没有动静就不再为它留终端；正常在跑的一轮不设上限。
  // 换了对话号的旧终端留着也不能用：不因 WeLink 留它，照常关掉并说明连接断了。
  terminalKeepBusy(now = Date.now()) {
    if (this.closed) return false;
    try {
      if (this.terminalCommandBusy === true || this.backgroundBusy(now) === true || (this.welinkHold() && !this.terminalThreadStale())) return true;
      if (this.turnInFlight() !== true) return false;
      if (this.turnStuck() !== true) return true;
      const client = this.client;
      const last = Math.max(Number(client?.lastEventAt) || 0, Number(client?.pending?.lastEventAt) || 0, Number(this.active?.at) || 0, Number(this.runtime?.startedAt) || 0);
      return last > 0 && now - last < BACKGROUND_BUSY_MAX_QUIET_MS;
    } catch { return false; }
  }
  closeTerminal({ quiet = false } = {}) {
    const held = this.welinkHold();
    this.stopTerminalWatch();
    this.stopTerminalTrust();
    this.staleTerminalWarned = false;
    clearTimeout(this.terminalTimer);
    this.terminalTimer = null;
    const term = this.terminal;
    this.terminal = null;
    this.terminalLaunchConfig = null;
    if (!term) { this.closeTuiGuard(); return; }
    try { term.kill(); } catch { /* 已退出 */ }
    // 终端进程退出时可能还会发请求（含拆实例）：先结束终端再关转发口，迟到的请求连不上 serve，不会拆掉共享实例。
    this.closeTuiGuard();
    this.terminalGone(held, { quiet });
  }
  watchTerminal(term) {
    this.stopTerminalWatch();
    if (this.options.permissionMode !== 'bypassPermissions') return;
    const watch = this.options.watchBypassWarning || require('./claude-trust-dialog').watchBypassWarning;
    let attached = true;
    const stop = watch({ onData: fn => term.onData(fn), write: data => {
      if (attached && this.terminal === term) term.write(data);
    } });
    this.stopBypassWatch = () => { attached = false; stop(); };
  }
  // 目录信任框（2026-12-23 绿区：取风险信息连 serve 失败后弹框，打字全被吞）。不分权限档；监听随终端进程起止，离开后台不停（审查 P1-3）。
  // 代点条件：终端带 --skip-safe-check 起、这个终端起来后用户没在里面按过键或点过鼠标（审查 P1-2：从终端创建起算，保温重接沿用）、
  // 还是这个终端。不满足、认不准或按完框还在：卡片上说一句；用户自己处理掉后撤掉这句。每个终端只尝试一次。
  watchTerminalTrust(term) {
    this.stopTerminalTrust();
    const watch = this.options.watchTrustDialog || require('./claude-trust-dialog').watchCardTrustDialog;
    const live = () => this.terminal === term;
    const notice = '后台终端停在 CodeAgent 的「是否信任此目录」确认页，打字不会显示：请在终端里用 ↑↓ 选中「Yes, I trust this folder」再按回车';
    const clear = () => { if (this.terminalTrustNotice === notice) { this.terminalTrustNotice = ''; this.emit('action-error-cleared', notice); } };
    const stop = watch({ onData: fn => term.onData(fn), write: data => { if (live()) term.write(data); } }, {
      canPress: () => {
        if (!live()) return 'detached';
        if (!this.terminalSkipSafeCheck) return 'no-skip-safe-check';
        if (this.terminalUserKeyAt) return 'user-typed';
        return true;
      },
      onAttempted: () => this.serveTrace('terminal-trust-pressed'),
      onAccepted: () => this.serveTrace('terminal-trust-accepted'),
      onNeedsUser: reason => {
        this.serveTrace('terminal-trust-needs-user', { reason });
        if (!live() || reason === 'detached') return;
        this.terminalTrustNotice = notice;
        this.emit('action-error', notice);
      },
      onResolved: () => { this.serveTrace('terminal-trust-resolved'); clear(); },
    });
    this.stopTrustWatch = () => { stop(); clear(); };
  }
  stopTerminalTrust() {
    const stop = this.stopTrustWatch;
    this.stopTrustWatch = null;
    stop?.();
  }
  stopTerminalWatch() {
    this.stopBypassWatch?.();
    this.stopBypassWatch = null;
  }
  resize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    if (this.terminal) { this.terminal.resize(cols, rows); this.terminalScreen?.resize(cols, rows); }
  }
  write(data) {
    if (this.terminal) {
      // 保温中的终端还连着改绑前的旧对话号：键盘输入不送过去（会发进旧对话，R23 P1-4）；提示一次，等它按新号重开。
      const launchedId = this.terminalLaunchConfig?.threadId;
      if (launchedId && this.threadId && launchedId !== this.threadId) {
        if (!this.staleTerminalWarned) { this.staleTerminalWarned = true; this.emit('action-error', '后台终端还连着之前的对话号，这次输入没有发出；这一轮答完后再打开「后台」'); }
        return;
      }
      // 用户在终端里按键或点鼠标（终端自动应答、鼠标移动不算）：信任框交给他自己选，不再代点（审查 P1-2）。
      if (!this.terminalUserKeyAt && require('./pty-user-input').hasPtyTakeoverInput(data)) this.terminalUserKeyAt = Date.now();
      this.terminal.write(data); return;
    }
    if (data === '\x03') this.interrupt().catch(error => this.emit('action-error', error.message));
  }
  // 卡片发出的这一轮还在共享 serve 里跑（含「结果不明」：serve 可能仍在跑）。serve 已退出、连接已断（client 已 fail）的不算：
  // 那一轮再也收不到终态，不能把会话锁死。session-manager 的休眠闸门据此把 Lite 在途回合算忙（2026-12-04 P0）。
  turnInFlight() {
    if (this.closed) return false;
    const client = this.client;
    if (!client || client.closed) return false;
    const serveGone = !!this.host && 'running' in this.host && !this.host.running;
    return !!(this.active || client.pending) && !serveGone;
  }
  // 共享 serve 里这个会话在跑不是卡片发起的活（后台终端里打的提问、斜杠命令）：服务端报忙、还没回到空闲（#139 审查 P2）。
  // 只给自动收会话的路径当「忙」用；用户亲手休眠 / 关闭不看它，免得服务端状态卡住时会话收不掉。
  // 上限（审查 P1）：服务端报忙的标记只靠空闲事件复位，断线重订后可能漏掉空闲而永久为真——距本会话最后一次事件
  // （或标记置位）超过 30 分钟就不再算忙，自动回收不会因此对这个会话永久失效。
  backgroundBusy(now = Date.now()) {
    if (this.closed) return false;
    const client = this.client;
    if (!client || client.closed) return false;
    const serveGone = !!this.host && 'running' in this.host && !this.host.running;
    if (serveGone) return false;
    if (this.terminalCommandBusy) return true;
    if (!client.busyWithoutPrompt) return false;
    const last = Math.max(Number(client.lastEventAt) || 0, Number(client.busySetAt) || 0);
    return last > 0 && now - last < BACKGROUND_BUSY_MAX_QUIET_MS;
  }
  // 这一轮卡住了：连接已断、结果不明或运行状态没连上。用户亲手关闭、休眠、重启、改回终端时据此放行（自动路径照样拒）。
  turnStuck() {
    // 守卫相关的改回终端（guardFallback）：原 serve 这一轮已请求停止，允许休眠闸门放行、按同一会话改用终端续上。
    if (this.guardReleased) return true;
    const client = this.client;
    if (!client || client.closed || client.pending?.unknown) return true;
    return this.runtime?.submission?.status === 'unknown' || this.runtime?.connection !== 'connected';
  }
  kill() {
    if (this.closed) return;
    // 只登记已闲置、明确关闭的个人卡。后台终端、审批、改道、休眠或正在执行的轮次均不碰。
    if (this.client?.personalCard && !this.closeReason && !this.active && !this.terminal && !this.terminalStarting &&
        !this.terminalCommandBusy && !this.recovering && !this.fellBack && !this.turnStuck()) this.client.retirement?.offer(this.client);
    // 关闭 Lite 会话时先让后台停下本轮（Lite 体验补齐 abortOnClose）：不然共享 serve 里这一轮会继续改文件、耗额度。
    // 只发一次中断、不等回音；关闭照常进行。只在真关闭时发：休眠、改回终端是 Hub 自己收会话，不替用户中断（closeReason='suspend'）。
    const client = this.client;
    if (this.liteParity.abortOnClose && this.closeReason !== 'suspend' && this.active && client && !client.closed && client.sessionId) {
      try {
        void client.call('POST', `/api/v2/session/${encodeURIComponent(client.sessionId)}/abort${client.query}`, {}, 5000)
          .then(res => { if (!(res.status >= 200 && res.status < 300)) console.warn(`[codeagent-serve] 关闭时中断未确认：${res.status} ${String(res.text || '').slice(0, 80)}`); });
      } catch { /* 关闭照常进行 */ }
    }
    this.stopLiteWatch();
    this.closeTerminal({ quiet: true });
    this.runtime = { ...this.runtime, background: null, scheduledWakeup: null, sessionCrons: null };
    if (this.onRemoteReconnected) this.host.off?.('reconnected', this.onRemoteReconnected);
    if (this.onRemoteReconnecting) this.host.off?.('reconnecting', this.onRemoteReconnecting);
    if (this.onRemoteGaveUp) this.host.off?.('exit', this.onRemoteGaveUp);
    try { super.kill(); }
    finally { this.host?.release(); }
  }
}

function lastTurnError(session) {
  const turn = [...session.history.values()].at(-1);
  return turn?.status === 'completed' ? 'CodeAgent 后台服务中途退出，这一轮已按会话记录补齐；已重新接上，可以直接继续发送。' : turn?.error || '';
}
// 给界面的子任务视图：进行中的全列，已结束的只留最近 3 个。
function liteSubtasksView(list = []) {
  const running = list.filter(child => !child.done), done = list.filter(child => child.done).slice(-3);
  if (!running.length && !done.length) return null;
  return { running: running.length, items: [...running, ...done].slice(0, 8).map(({ id, title, step, done: finished, error, startedAt }) => ({ id, title, step, done: !!finished, ...(startedAt ? { startedAt } : {}), ...(error ? { error } : {}) })) };
}

module.exports = { transcriptReplayLog, CodeAgentServeSession, BACKGROUND_BUSY_MAX_QUIET_MS, TERMINAL_KEEP_MS, SERVE_HANDOVER, RECONNECTED_NOTICE, RESUME_INTERRUPTED,
  SERVE_EXIT_INTERRUPTED, liteSubtasksView, readStoredCodeAgentOutcome, fillAnswerFromRecord };
