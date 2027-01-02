'use strict';

// 只对 session.channelPrimary === 'structured' 的会话生效；纯终端与旧试点（Lite / 卡片接力）会话一律返回空，界面保持原样。
//   ② 3 分钟没有真实输出：状态行变成「点这里看后台」，后台按钮带小圆点；有输出即复原
//   ③ 需要用户决定的事（结果不明、需要在终端里做）作为卡片进对话流，不做浮层横幅

const { SILENCE_MS: STALE_OUTPUT_MS, lastResumeAt, warningText } = require('../core/session-warning');
// 结构化会话的唯一判据（设计 v2 §2.3 三类会话矩阵）。
const isStructuredSession = session => !!session && session.channelPrimary === 'structured';
function channelFamilyOf(session) {
  const kind = String(session?.kind || '').replace(/-resume$/, '');
  // ACP 卡片一族（core/acp-cli-families.js）族名就是 kind。
  return { claude: 'claude', codeagent: 'codeagent', 'deepseek-acp': 'dsh', opencode: 'opencode', kimi: 'kimi', pi: 'pi', qwen: 'qwen', glm: 'glm' }[kind] || null;
}
const PENDING_HINT = '终端这一轮在跑：这里发的话排到这一轮结束后发送';
const FALLBACK_PREFIX = /^已转到终端继续\s*·\s*(?:原因[：:]\s*)?/;

function formatAge(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

// 状态行①只放短句，完整原因放 hover（设计修订 3 F2）。
const REASON_MAX = 28;
function shortReason(text, max = REASON_MAX) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('；'), cut.lastIndexOf('，'), cut.lastIndexOf('。'));
  return (stop >= 8 ? cut.slice(0, stop) : cut.slice(0, max - 1)) + '…';
}

function normalizeEvent(event) {
  if (!event || typeof event !== 'object' || !event.sessionId) return null;
  const channel = ['structured', 'pty', 'pty-attached'].includes(event.channel) ? event.channel : null;
  // fencePersistFailed：写权换代没能落盘，主进程拒写（会话暂停发送），直到重新交接成功。主进程可能只带布尔字段。
  const phase = event.fencePersistFailed === true ? 'fencePersistFailed'
    : ['active', 'handing-off', 'failed', 'fencePersistFailed'].includes(event.phase) ? event.phase : 'active';
  const tool = event.unknownTool && typeof event.unknownTool === 'object'
    ? { id: String(event.unknownTool.id || ''), name: String(event.unknownTool.name || '').trim() || '工具',
      // 设计修订 4 第 5 条：卡片绑定是哪一次不明（unknownId + epoch），按钮提交时带上做 CAS。
      unknownId: String(event.unknownTool.unknownId || event.unknownTool.id || ''),
      epoch: event.unknownTool.epoch ?? null }
    : null;
  return {
    sessionId: String(event.sessionId),
    channel,
    phase,
    step: Number(event.step) || 0,
    stepTotal: Number(event.stepTotal) || 0,
    etaSec: Number(event.etaSec) || 0,
    reason: String(event.reason || '').trim(),
    reasonDetail: String(event.reasonDetail || '').trim(),
    stepDetail: String(event.stepDetail || '').trim(),
    handoffTo: ['structured', 'pty', 'pty-attached'].includes(event.handoffTo) ? event.handoffTo : null,
    reconnectStartedAt: Number.isSafeInteger(event.reconnectStartedAt) && event.reconnectStartedAt > 0 ? event.reconnectStartedAt : null,
    fence: Number(event.fence) || 0,
    epoch: event.epoch != null && Number.isFinite(Number(event.epoch)) ? Number(event.epoch) : null,
    unknownTool: tool,
    // 只计真正等投递的条目（主进程口径）；已发出在途待核对的在 outboxInFlight，不进「待发 / 排队 N 条」。
    outboxPending: Math.max(0, Number(event.outboxPending) || 0),
    outboxInFlight: Math.max(0, Number(event.outboxInFlight) || 0),
    // 组队等投递方自己扣着的条数（不在待发箱里），只用于显示「待发 N 条」。
    heldElsewhere: Math.max(0, Number(event.heldElsewhere) || 0),
    lastOutputAt: Number(event.lastOutputAt) || 0,
    // 自动兜底：合同字段 auto:true；core 的状态里以 manual:false + 「已转到终端继续」原因表达，两种都认。
    toolRunning: event.toolRunning === true,
    // 正在跑的工具（结构化事件判断），状态行写「正在执行 Bash」。
    activeTool: event.activeTool && typeof event.activeTool === 'object' && event.activeTool.name
      ? { name: String(event.activeTool.name), startedAt: Number(event.activeTool.startedAt) || 0,
        // U3：工具参数的一句短话（命令 / 文件名），侧栏雷达显示「正在运行 npm test」。
        detail: String(event.activeTool.detail || '') } : null,
    // 修订 5 B2：已登记「本轮结束后切到终端」。
    deferredTo: ['pty', 'structured'].includes(event.deferredTo) ? event.deferredTo : null,
    // 延后的缘由（card-queued = 卡片里发的话在等终端这一轮结束）与卡片排队条数。
    deferReason: String(event.deferReason || ''),
    cardQueued: Math.max(0, Number(event.cardQueued) || 0),
    // CodeAgent 共享服务端排队的本会话卡片消息条数（v2.1 R1）；主进程没报时为 null（不据此清排队标记）。
    serverQueued: Object.prototype.hasOwnProperty.call(event, 'serverQueued') ? Math.max(0, Number(event.serverQueued) || 0) : null,
    // Claude 真实终端里在等你确认（权限 / 选择）。
    terminalNeedsInput: event.terminalNeedsInput === true,
    // F04：真实终端里的 CLI 已退出（PowerShell 还在），状态行给「回到卡片」。
    terminalExited: event.terminalExited === true,
    // Codex 挂接中终端里有待确认的审批，交回按 K2 延后到审批确认、该回合结束后。
    approvalPending: event.approvalPending === true || event.deferReason === 'terminal-approval'
      || event.terminalApprovalPending === true,
    // 可提升 2：交接时带上的模型与思考档。
    carried: event.carried && typeof event.carried === 'object'
      ? { model: String(event.carried.model || ''), effort: String(event.carried.effort || '') } : null,
    auto: event.auto === true || (event.manual === false && FALLBACK_PREFIX.test(String(event.reason || ''))),
    // 设计修订 6 K5：回合进行中热接失败，不静默改冷接，给两个选择。
    hotAttachFailed: event.hotAttachFailed && typeof event.hotAttachFailed === 'object'
      ? { error: String(event.hotAttachFailed.error || ''), at: Number(event.hotAttachFailed.at) || 0 } : null,
    uncertainSends: Array.isArray(event.uncertainSends)
      ? event.uncertainSends.filter(item => item && item.id).map(item => ({ id: String(item.id), text: String(item.text || ''),
        why: item.why === 'not-started' ? 'not-started' : '' }))
      : [],
  };
}

// 每个会话一份最新状态，外加本地的「用户已处理」记录（决策卡变灰留痕用）。
function createChannelStateStore() {
  const states = new Map();
  const listeners = new Set();
  const notify = sessionId => { for (const fn of listeners) { try { fn(sessionId); } catch {} } };
  return {
    apply(event) {
      const next = normalizeEvent(event);
      if (!next) return null;
      const prev = states.get(next.sessionId) || {};
      const merged = { ...next, updatedAt: Date.now() };
      // 用户已对同一个工具做过决定：保留已处理记录，等主进程清掉 unknownTool 后再一起消失。
      merged.unknownResolved = prev.unknownResolved && next.unknownTool && prev.unknownResolved.toolId === next.unknownTool.unknownId
        ? prev.unknownResolved : null;
      // 「这条需要在终端里做」：主进程在 channel-state 里带 needsTerminal{text,at}（用户接管或下一条正常提交后清空）；
      // 没带这个字段时沿用本地由发送回执置上的那张卡。已处理的卡留痕到用户关掉。
      if (event && Object.prototype.hasOwnProperty.call(event, 'needsTerminal')) {
        const nt = event.needsTerminal;
        if (nt && typeof nt === 'object') {
          const at = Number(nt.at) || 0;
          merged.needsTerminal = prev.needsTerminal && prev.needsTerminal.at === at ? prev.needsTerminal
            : { command: String(nt.text || '').trim().split(/\s+/)[0] || '', at, done: '' };
        } else merged.needsTerminal = prev.needsTerminal && prev.needsTerminal.done ? prev.needsTerminal : null;
      } else merged.needsTerminal = prev.needsTerminal || null;
      // 交接完成那一刻记下时间，状态行在随后 60 秒里说明「已带上：模型 · 思考」。
      merged.carriedAt = next.carried && next.phase === 'active'
        ? (prev.carried && prev.carriedAt && prev.carried.model === next.carried.model && prev.carried.effort === next.carried.effort ? prev.carriedAt : Date.now())
        : 0;
      // 「可能没送到」的条目：主进程列出仍待决定的，本地记下用户已点过的（变灰留痕，主进程移除后消失）。
      const handled = prev.sendsHandled || {};
      merged.sendsHandled = {};
      for (const item of merged.uncertainSends) if (handled[item.id]) merged.sendsHandled[item.id] = handled[item.id];
      // 一次「已转到终端继续」的原因要留到用户回到卡片，期间普通 active 事件不带原因也不能抹掉它。
      merged.fallbackReason = next.channel === 'structured' ? ''
        : (next.auto && next.reason ? next.reason.replace(FALLBACK_PREFIX, '') || next.reason : prev.fallbackReason || '');
      states.set(next.sessionId, merged);
      notify(next.sessionId);
      return merged;
    },
    get(sessionId) { return states.get(String(sessionId)) || null; },
    markUnknownResolved(sessionId, action) {
      const state = states.get(String(sessionId));
      if (!state || !state.unknownTool) return null;
      state.unknownResolved = { toolId: state.unknownTool.unknownId, action };
      notify(state.sessionId);
      return state;
    },
    markSendHandled(sessionId, id, action) {
      const state = states.get(String(sessionId));
      if (!state || !(state.uncertainSends || []).some(item => item.id === id)) return null;
      state.sendsHandled = { ...(state.sendsHandled || {}), [id]: action };
      notify(state.sessionId);
      return state;
    },
    markNeedsTerminal(sessionId, command) {
      const id = String(sessionId);
      const state = states.get(id) || { sessionId: id, channel: null, phase: 'active' };
      state.needsTerminal = { command: String(command || '').trim(), at: Date.now(), done: '' };
      states.set(id, state);
      notify(id);
      return state;
    },
    resolveNeedsTerminal(sessionId, done) {
      const state = states.get(String(sessionId));
      if (!state || !state.needsTerminal) return null;
      if (done) state.needsTerminal.done = done; else state.needsTerminal = null;
      notify(state.sessionId);
      return state;
    },
    delete(sessionId) { states.delete(String(sessionId)); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

function channelOf(session, state) {
  if (session && !isStructuredSession(session)) return null;
  if (state && state.channel) return state.channel;
  if (session && ['structured', 'pty', 'pty-attached'].includes(session.channel)
      && session.channelPrimary === 'structured') return session.channel;
  if (session && session.channelPrimary === 'structured') return 'structured';
  return null;
}

function lastOutputAt(session, state) {
  return Math.max(
    lastResumeAt(),
    Number(session?.nativeRuntime?.startedAt) || 0,
    Number(session?.nativeRuntime?.submission?.submittedAt) || 0,
    Number(session?.runStartedAt) || 0,
    Number(session?.cardWorkingSince) || 0,
    Number(state && state.lastOutputAt) || 0,
    Number(session && session.nativeFeedback && session.nativeFeedback.receivedAt) || 0,
    Number(session && session.lastOutputAt) || 0,
  );
}

function toolRunning(session, state) {
  if (state?.toolRunning || state?.activeTool || session?.nativeRuntime?.liteWatch?.phase === 'tool') return true;
  if (session?.backgroundJobs?.running?.length || session?.nativeRuntime?.background?.tasks?.length) return true;
  if (session && session.currentCardActivity && session.currentCardActivity.status === 'running') return true;
  return !!(session && Array.isArray(session.liveToolActivities)
    && session.liveToolActivities.some(item => item && item.status === 'running'));
}

// CodeAgent 已按本轮的事件、排队位置和工具时限判断过。其他位置不能再凭终端出字时间猜一次。
function hasOwnWatch(session) {
  return session?.codeagentRunMode === 'serve' && session.nativeRuntime?.liteParity?.silenceHint !== false;
}
function canCheckSilence(session) {
  const r = session?.nativeRuntime;
  const error = session?.nativeActionError;
  return !hasOwnWatch(session) && (!error || session?.nativeActionErrorKind === 'dsh-tool-connection' ||
    require('../core/native-action-notice').noticeKind(error) === 'info') &&
    !r?.configurationError && !r?.cancellation && !r?.requests?.length &&
    (r?.submission?.status !== 'unknown' || (r.progressAfterUnknown && r.progressAfterUnknown === r.submission.id)) &&
    (!r?.state || r.state === 'running') &&
    (!r?.connection || r.connection === 'connected');
}

/**
 *
 * 输出：状态行要显示的东西。channel 为 null 表示这是老的纯终端会话，调用方保持原样显示。
 */
// 真机实测的打开真实终端用时：Claude 冷接约 8 秒、交回约 1 秒；CodeAgent 挂接 TUI 约 10 秒（设计 v2.1 R1，首次约 20 秒）；
// DSH 冷接约 6 秒（R2，宿主冷启时更久）。
// opencode（ACP 卡片一族）两头都是冷启（停旧进程再起新进程）：本机真机实测打开终端约 12 秒、收回卡片约 9 秒。
const HANDOFF_ETA_SEC = Object.freeze({ claude: { pty: 8, structured: 1 }, codeagent: { pty: 10, structured: 1 }, dsh: { pty: 6, structured: 1 }, opencode: { pty: 12, structured: 9 }, kimi: { pty: 8, structured: 5 }, pi: { pty: 6, structured: 5 }, qwen: { pty: 6, structured: 4 }, glm: { pty: 6, structured: 5 } });
function measuredHandoffEta(session, state) {
  const family = channelFamilyOf(session);
  // 交接中 channel 可能已先换成目标，方向以主进程给的 handoffTo 为准。已用时超过预计就不再写预计。
  const elapsed = /已(?:等待)?\s*(\d+)\s*秒/.exec(state?.stepDetail || '');
  const to = state?.handoffTo ? (state.handoffTo === 'structured' ? 'structured' : 'pty') : state?.channel === 'structured' ? 'pty' : 'structured';
  const sec = family && HANDOFF_ETA_SEC[family]?.[to];
  return sec && !(Number(elapsed?.[1]) > sec) ? ` · 约 ${sec} 秒` : '';
}

function isReconnecting(state) {
  return state?.phase === 'handing-off' && state.handoffTo === 'structured' && state.reconnectStartedAt > 0;
}

function deriveChannelStatus(session, state, { now = Date.now(), runtime = null } = {}) {
  const channel = channelOf(session, state);
  const empty = { channel: null, text: '', tone: '', stale: false, staleText: '', backstageDot: false,
    composerHint: '', takeoverLabel: '', takeoverTo: '', busy: false, override: false, staleAge: '', title: '',
    deferred: false, forceAvailable: false, carriedText: '', cancelDeferred: false };
  if (!channel) return empty;
  const phase = state && state.phase || 'active';
  const reconnecting = isReconnecting(state);
  if (state?.reason) state = { ...state, reason: warningText(state.reason, { reconnecting }) };
  const result = { ...empty, channel, family: channelFamilyOf(session) };
  // 打开真实终端会不会中断正在跑的一轮：CodeAgent、Codex 是挂接上去，不中断（Codex 退回普通连接后要重启进程，会中断）。
  result.openInterrupts = result.family !== 'codeagent' && (session?.runtimeBackend !== 'codex-app-server' || !!session.nativeRuntime?.transportFallback);

  if (phase === 'handing-off') {
    // 设计修订 6 K9：显示步骤名（core 的 stepDetail），不显示「第 3/10 步」。
    // 等待时间保留到秒。通常需要多久留在悬停说明里，正文按是否超时统一显示预计时间。
    const detail = String(state.stepDetail || '').replace(/（通常约 \d+ 秒）$/, '');
    const step = detail ? ` · ${shortReason(detail, /已(?:等待)?\s*\d+\s*秒$/.test(detail) ? 32 : 20)}` : '';
    // 复用输入栏现有的秒钟。原地重连按同一次启动计时，收到排队更新也不从零开始。
    const elapsed = reconnecting ? Math.floor((now - state.reconnectStartedAt) / 1000) : 0;
    const timing = reconnecting
      ? (elapsed > 0 && !/已(?:等待|用时|用)?\s*\d+\s*秒/.test(step) ? ` · 已等待 ${elapsed} 秒` : '')
      : measuredHandoffEta(session, state);
    const why = state.reason && !reconnecting ? ` · ${shortReason(state.reason)}` : '';
    result.title = [state.stepDetail, state.reason].filter(Boolean).join('\n');
    // C19：交接中排着的话也写出条数（交接完成后发出），不只写「正在交接」。
    const waiting = (Number(state.outboxPending) || 0) + (Number(state.heldElsewhere) || 0);
    const queued = waiting > 0 ? ` · 待发 ${waiting} 条` : '';
    result.text = reconnecting ? `正在自动重连${timing}${queued}${step}` : `正在切换${step}${timing}${queued}${why}`;
    result.tone = 'busy';
    result.busy = true;
    result.override = true;
    result.composerHint = reconnecting ? '正在自动重连，消息会在恢复连接后发送' : '正在切换，消息会在切好后自动发出';
    // 修订 5 B1：交接卡住时随时可以强制用终端打开，不排队、不禁用。
    // 入口只放「后台」右键菜单，状态行不出现这个按钮。
    result.forceAvailable = true;
    result.takeoverLabel = '强制用终端打开';
    result.takeoverTo = 'force';
    return result;
  }
  if (phase === 'fencePersistFailed') {
    result.text = `写权没能保存，暂停发送${state.reason ? ' · 原因：' + shortReason(state.reason) : ''}`;
    result.title = `写权没能保存到磁盘，为免两边同时写，这个会话暂停发送${state.reason ? ' · 原因：' + state.reason : ''}；可右键「后台」强制用终端打开`;
    result.tone = 'warn';
    result.override = true;
    result.forceAvailable = true;
    result.composerHint = '写权没能保存，这个会话暂停发送；可右键「后台」强制用终端打开';
  }
  if (phase === 'failed') {
    result.openFailed = true;
    // 两边都没接上，不去后台就继续不了：只说去哪儿，原始原因放悬停说明。
    result.text = '需要到后台继续';
    result.title = ['点「后台」会重新打开真实终端，用同一个会话接着做', state.reason].filter(Boolean).join('\n');
    result.tone = 'warn';
    result.override = true;
    result.forceAvailable = true;
  }

  // 结果不明未确认前，主进程会扣住一切自动提交；状态行直说在等什么。
  const blocked = state && state.unknownTool && !state.unknownResolved;
  if (blocked && !result.text) {
    result.text = '等你确认上一步 · 见对话最下方';
    result.tone = 'warn';
    result.override = true;
    // 设计修订 6 K8：用户亲手打字直接发出，并视为已核对；自动来源仍排队。
    result.composerHint = '上一步结果不明：你直接发话就算已核对，会照常发出';
  }

  const working = runtime && ['running', 'starting'].includes(runtime.state);
  result.working = !!working || !!(state && (state.toolRunning || state.activeTool));
  if (channel === 'pty' || channel === 'pty-attached') {
    const fallback = state && state.fallbackReason;
    const attached = channel === 'pty-attached';
    if (!result.text) {
      const note = !fallback && state && state.reason ? ` · ${shortReason(state.reason)}` : '';
      // 真实终端开着时卡片照常可用，不说「接管」；CodeAgent 挂接时卡片与终端同时可用（v2.1 R1）。
      const head = '真实终端已打开';
      result.text = fallback ? `已转到终端继续 · 原因：${shortReason(fallback)}` : `${head}${note}`;
      result.tone = fallback || note ? 'warn' : 'pty';
      if (fallback) result.title = `已转到终端继续 · 原因：${fallback}`;
      else if (note) result.title = `${head} · ${state.reason}`;
    }
    if (state && state.terminalExited && !result.busy) {
      // 终端里已经没有 Claude 了：不再写「正在工作」，给一个回到卡片的按钮；卡片里发话也会先回到卡片再发。
      result.text = '真实终端已退出 · 点此回到卡片';
      result.title = '真实终端里的 Claude 已经退出，卡片里发的话不会送进空的命令行；点此回到卡片，排队的话随后发出';
      result.tone = 'warn';
      result.override = true;
      result.working = false;
      result.terminalExited = true;
    }
    // 在哪发走哪。卡片里发：终端空闲先回到卡片再发（约 1 秒）；这一轮在跑时排到本轮结束。
    if (result.working) result.composerHint = PENDING_HINT;
    // 收起真实终端只在「后台」右键菜单里（离开终端 3 分钟也会自动收起），状态行不常驻这个按钮。
    result.takeoverLabel = '收起真实终端';
    result.takeoverTo = 'structured';
    if (state && state.deferredTo === 'structured' && !result.busy) {
      result.tone = 'busy';
      result.deferred = true;
      if (state.deferReason === 'card-queued') {
        // 卡片里发的话在等终端这一轮结束：结束后自动收起终端并发出；可以打断并发送。
        result.text = '排队中 · 终端这一轮结束后发送';
        result.takeoverLabel = '打断并发送';
        result.takeoverTo = 'send-now';
        if (state.terminalNeedsInput) {
          // 终端这一轮停在等你确认，不确认就不会结束，排队的话也就一直发不出去。
          result.text = '排队中 · 终端在等你确认，确认后这一轮结束再发送';
          result.tone = 'warn';
          result.title = '真实终端里有一个等你确认的问题（权限 / 选择）：切到终端处理；也可以点「打断并发送」';
        }
      } else {
        result.text = '这一轮结束后收起真实终端';
        result.cancelDeferred = true;
        result.takeoverLabel = '立即收起（会打断）';
        result.takeoverTo = 'structured-now';
      }
      if (attached && state.approvalPending) {
        result.text = '终端里有一个待确认的审批，请在终端里确认';
        result.tone = 'warn';
        result.title = '请在终端里确认或拒绝这次审批；这一轮结束后再收起真实终端';
        result.takeoverLabel = '立即收起（会中断这次命令）';
        result.takeoverTo = 'structured-now';
      }
    } else if (attached && state && state.approvalPending && !result.busy) {
      // 终端开着不登记延后，终端里的审批也要在卡片状态行提示（不只在「本轮结束后收起」时）。
      result.text = '终端里有一个待确认的审批，请在终端里确认';
      result.tone = 'warn';
      result.title = '这一轮是在终端里发起的，审批请在真实终端里确认或拒绝';
    }
    const waiting = state ? state.outboxPending + (state.heldElsewhere || 0) : 0;
    // 状态行只留一项要紧的：排队条数；什么时候发送见气泡上的「排队中」和悬停说明。
    if (attached && waiting > 0) result.text += ` · 排队 ${waiting} 条`;
    else if (result.terminalExited) { if (waiting > 0) result.text += ` · 待发 ${waiting} 条`; }
    else if (!attached && state && state.outboxPending > (state.cardQueued || 0)) result.text += ' · 正在送出排队的话';
    return withCarried(result, state, now);
  }

  // 点「后台」立即打开真实终端。
  // 业务页「查看后台」等路径在回合进行中会登记为本轮结束后打开（K2），
  // 这条延后只在「后台」右键菜单里显示（可取消或立即打开），状态行不出现延后字样。
  result.takeoverLabel = '在真实终端打开';
  result.takeoverTo = 'pty';
  if (state && state.deferredTo === 'pty') result.terminalDeferred = true;
  // 状态行只留一项真正要知道的（少打扰）：有原因写原因；在跑写正在做什么；空闲不写，交给原有的运行结论。
  // 只有本次持续静默才给打开终端的入口。
  let line = '';
  if (working) {
    // 结构化事件里有正在跑的工具时写出工具名（PTY 时代只能从屏幕猜）。
    const tool = state && state.activeTool && state.activeTool.name;
    // 连不上模型服务（引擎在退避重试）：这一项比「正在工作」更要紧，写原因（真机 F06）。
    let retryLine = '';
    try { retryLine = require('../core/claude-native-runtime').structuredConnectionRetryLine(session); } catch { retryLine = ''; }
    line = retryLine || (tool ? `正在执行 ${String(tool).slice(0, 40)}` : '正在工作');
    const outAt = lastOutputAt(session, state);
    // 设计修订 2 第 11 条：有工具正在运行（长命令、长测试）时不算「没有输出」。
    if (!blocked && !retryLine && runtime.state === 'running' && canCheckSilence(session) &&
        outAt > 0 && now - outAt >= STALE_OUTPUT_MS && !toolRunning(session, state)) {
      result.stale = true;
      result.backstageDot = true;
      result.staleAge = `最近输出 ${formatAge(now - outAt)}前`;
      result.staleText = result.openInterrupts ? `${result.staleAge} · 点这里打开真实终端（会中断这一轮）` : `${result.staleAge} · 点这里打开真实终端`;
    }
  }
  if (state && state.reason) { result.title = [state.reason, state.reasonDetail].filter(Boolean).join('\n'); line = shortReason(state.reason); }
  if (!result.text) {
    result.text = line;
    result.tone = result.stale || (state && state.reason) ? 'warn' : working ? 'run' : 'idle';
    result.override = !!working;
  }
  if (state && state.outboxPending > 0) result.text = [result.text, `待发 ${state.outboxPending} 条`].filter(Boolean).join(' · ');
  return withCarried(result, state, now);
}

// tone：error = 侧栏红点（与运行异常同列）；wait = 算「等你处理」；busy = 只进悬停说明。非结构化会话返回 null。
function sidebarChannelNote(session, state) {
  if (!isStructuredSession(session) || !state) return null;
  if (isReconnecting(state)) return { tone: 'busy', label: '重连中', message: state.stepDetail || '正在自动重连' };
  if (state.reason) state = { ...state, reason: warningText(state.reason) };
  if (state.phase === 'fencePersistFailed') return { tone: 'error', label: '暂停发送', message: '写权没能保存' + (state.reason ? '：' + state.reason : '') };
  if (state.phase === 'failed') return { tone: 'error', label: '去后台继续', message: ['点「后台」会重新打开真实终端，用同一个会话接着做', state.reason].filter(Boolean).join('\n') };
  if (state.phase === 'handing-off') return { tone: 'busy', label: '切换中', message: state.stepDetail || '正在切换通道' };
  if (state.unknownTool && !state.unknownResolved) return { tone: 'wait', label: '等你确认', message: '上一步结果不明，见对话最下方' };
  if (state.needsTerminal && !state.needsTerminal.done) {
    return { tone: 'wait', label: '需要终端', message: `${state.needsTerminal.command || '这条命令'} 要在真实终端里做` };
  }
  const queued = (Number(state.outboxPending) || 0) + (Number(state.heldElsewhere) || 0) + (Number(state.serverQueued) || 0);
  if (queued > 0) return { tone: 'busy', label: `排队 ${queued} 条`, message: '上一轮结束后发送' };
  return null;
}

const CARRIED_SHOW_MS = 60 * 1000;
function withCarried(result, state, now) {
  const carried = state && state.carried;
  if (!carried || !state.carriedAt || now - state.carriedAt > CARRIED_SHOW_MS || result.busy) return result;
  const bits = [carried.model && `模型 ${carried.model}`, carried.effort && `思考 ${carried.effort}`].filter(Boolean);
  if (!bits.length) return result;
  // 交接字样不进状态行正文（主路径），只放悬停说明。
  result.carriedText = `已带上：${bits.join(' · ')}`;
  result.title = [result.title, result.carriedText].filter(Boolean).join('\n');
  return result;
}

function composeStatusText(ch, baseText, { inBackstage = false } = {}) {
  const base = String(baseText || '').trim();
  if (!ch || !ch.channel) return base;
  // 已经在看后台时不再指路，只把「最近输出多久前」留在状态行里。
  const text = inBackstage && ch.stale && ch.staleAge && !ch.busy ? `${ch.text} · ${ch.staleAge}` : ch.text;
  if (!text) return base;
  if (ch.override || !base || ch.channel === 'structured') return text;
  return `${text} · ${base}`;
}

// 状态行的一个动作：长时间无输出时「点这里看后台」（已经在看后台就不再指路）；终端接管中「回到卡片」。
// 结构化会话的状态行不再给「强制用终端打开」「立即接管」（都收进「后台」右键菜单）；
// 终端接管中（真实终端路径内部）的「立即交回 / 交回结构化」保留。
function channelStatusAction(ch, { inBackstage = false } = {}) {
  if (!ch || !ch.channel) return null;
  if (ch.deferred) return { kind: 'channel-takeover-now', label: ch.takeoverLabel, to: ch.takeoverTo };
  if (ch.openFailed) return { kind: 'channel-takeover-now', label: '打开后台', to: 'force' };
  if (ch.terminalExited) return { kind: 'channel-takeover-now', label: '回到卡片', to: 'structured' };
  if (ch.stale && ch.staleText && !inBackstage) return { kind: 'channel-open-backstage', label: ch.staleText };
  // 真实终端开着时状态行不再给「交回」按钮（视图随便切，3 分钟不看自动收起；要立刻收起就右键「后台」）。
  return null;
}

// 状态行的第二个动作：延后接管 / 交回期间可以「取消」（设计修订 6 K2）。
function channelSecondaryAction(ch) {
  if (!ch) return null;
  if (ch.cancelDeferred) return { kind: 'channel-cancel-deferred', label: '取消' };
  // 状态行不常驻「用终端打开」，真实终端入口就是「后台」按钮。
  return null;
}

// 原生面板里不需要用户决定的状态句，放输入框状态行（2026-12-07 从输入框上方的浮层挪过来）：
// 正在停止、停止结果未确认、正在更新设置、尚未开始、配置报错。返回 { text, tone } 或 null。
function nativeStatusNotice(session, { now = Date.now() } = {}) {
  const backend = session && session.runtimeBackend;
  if (!['claude-stream-json', 'codex-app-server', 'acp', 'agy-acp'].includes(backend)) return null;
  const r = session.nativeRuntime || {};
  if (r.cancellation && r.cancellation.status === 'unknown') return { text: '停止结果未确认，请核对上次任务；不会自动重发', tone: 'warn' };
  if (r.cancellation && r.cancellation.status === 'pending') {
    const since = Number(r.cancellation.requestedAt) || 0;
    const seconds = since ? Math.max(0, Math.round((now - since) / 1000)) : 0;
    return { text: since ? `正在停止… · 已 ${seconds} 秒` : '正在停止，等待确认', tone: '' };
  }
  if (backend === 'acp' && r.dshRateLimit && r.dshRateLimit.turnId === r.turnId) {
    return { text: '服务端限流，约 ' + r.dshRateLimit.seconds + ' 秒后自动重试', tone: '' };
  }
  if (backend === 'claude-stream-json' && r.configurationChange) return { text: '正在更新设置，等待 Claude 确认', tone: '' };
  if (r.configurationError) return { text: warningText(r.configurationError), tone: 'warn' };
  if (r.connection === 'unstarted') return { text: '尚未开始，收到消息后启动', tone: '' };
  return null;
}

// CodeAgent-Lite 工具在自己时限内跑着（等后台任务、长命令）时写「正在等 X · 已 N 分 N 秒」，不报「可能卡住」（2026-12-07 卡片断线修复）。
const LITE_TOOL_LABEL = { TaskOutput: '后台任务', BashOutput: '后台任务', Bash: '命令', Read: '读文件', Grep: '搜索', Glob: '搜索',
  Edit: '改文件', MultiEdit: '改文件', Write: '写文件', WebFetch: '网页', WebSearch: '搜索网页', Task: '子任务' };
// 断线后卡片自己恢复了（已自动接上 / 按会话记录同步）：只在状态行补半句，不当报错（同上）。
const LITE_LINK_NOTE = { reconnected: '连接断过一次，已自动接上', transcript: '按会话记录同步进度' };
// 时长写成「45 秒 / 2 分 45 秒 / 1 小时 5 分」，按当前语言取词。
function liteSpan(seconds) {
  const { t } = require('../core/i18n');
  if (seconds < 60) return t('{0} 秒', seconds);
  const minutes = Math.floor(seconds / 60), rest = seconds % 60;
  if (minutes < 60) return rest ? t('{0} 分 {1} 秒', minutes, rest) : t('{0} 分钟', minutes);
  return t('{0} 小时 {1} 分', Math.floor(minutes / 60), minutes % 60);
}

// CodeAgent-Lite 每轮静默 15 秒后的「最近一步」：不再在输入框上方另起一行，并进状态行（2026-12-07）。
// 「可能卡住」仍在输入框上方给「看后台」「停止」。工具在跑、连接自动恢复这两种状态句也在这里（卡片断线修复），按当前语言取词。
function liteStepNotice(session, { now = Date.now() } = {}) {
  if (session?.codeagentRunMode !== 'serve') return '';
  const r = session.nativeRuntime || {};
  if (r.cancellation?.status === 'pending') return '';
  if ((r.state && r.state !== 'running') || (r.connection && r.connection !== 'connected') ||
      (r.submission?.status === 'unknown' && !r.progressAfterUnknown)) return '';
  const { t } = require('../core/i18n');
  const link = LITE_LINK_NOTE[r.liteLink?.state] ? t(LITE_LINK_NOTE[r.liteLink.state]) : '';
  const watch = r.liteWatch;
  if (!watch || (watch.turnId && r.turnId && watch.turnId !== r.turnId)) return link;
  if (watch.phase === 'stuck') return '';
  const seconds = Math.max(0, Math.round((now - (Number(watch.since) || now)) / 1000));
  let text;
  if (watch.phase === 'tool') {
    const name = String(watch.tool || '');
    const tool = LITE_TOOL_LABEL[name] ? t('{0}（{1}）', LITE_TOOL_LABEL[name], name) : (name || t('工具'));
    text = t('正在等{0}', tool) + ' · ' + t('已 {0}', liteSpan(seconds));
  } else {
    // 只取句式再填值：最近一步里夹着命令、路径，不送去翻译（英文界面整句是英文，不和连接状态句中英混排）。
    const fill = (template, values) => template.replace(/\{(\d)\}/g, (m, i) => String(values[Number(i)] ?? m));
    text = watch.step ? fill(t('最近一步：{0}（{1} 秒前）'), [watch.step, seconds]) : fill(t('{0} 秒没有新内容'), [seconds]);
  }
  return link ? text + ' · ' + link : text;
}

// 对话流里需要用户决定的卡片（第 3 层）。done 非空时卡片变灰并留一行已处理记录。
function deriveChannelDecisions(state) {
  const cards = [];
  if (!state) return cards;
  if (state.unknownTool) {
    const resolved = state.unknownResolved;
    cards.push({
      kind: 'unknown-result',
      key: `unknown:${state.unknownTool.unknownId || state.unknownTool.name}:${state.unknownTool.epoch ?? ''}`,
      unknownId: state.unknownTool.unknownId,
      epoch: state.unknownTool.epoch,
      title: `上一步结果不明：${state.unknownTool.name} 可能执行了一半`,
      desc: '交接时这一步还没返回结果，请先在终端或文件里核对它实际做到哪里。确认前不会自动发出任何消息；点「已核对，继续」只解除等待，不会替你让模型继续；你直接在输入框发话也算已核对，这张卡会自动收起。',
      actions: [
        { id: 'continue', label: '已核对，继续', primary: true },
        { id: 'discard', label: '放弃这一步' },
      ],
      done: resolved ? (resolved.action === 'discard' ? '已放弃这一步' : '已核对 · 要不要让它继续由你在输入框里说') : '',
    });
  }
  const handled = state.sendsHandled || {};
  for (const item of state.uncertainSends || []) {
    const text = item.text.replace(/\s+/g, ' ').trim();
    cards.push({
      kind: 'uncertain-send',
      key: `uncertain-send:${item.id}`,
      sendId: item.id,
      // 设计 v2.1 R4-6：只有证明未送达才自动补发；15 秒没起回合只标「可能未送达，可重发」，不自动重发。
      title: item.why === 'not-started' ? '可能未送达，可重发' : '结果不明：这句话可能没送到',
      // 2026-12-07：说明压成一句人话（原文只留前 40 字）；两个按钮各会怎样放在按钮的悬停提示里。判定与重发规则不变。
      // 用户原话单独放在 quote 里（界面上标 data-i18n-skip，英文界面不翻原话）；desc 是不含原话的固定句子。
      desc: item.why === 'not-started' ? '你发的这句话 15 秒没开始处理，没有自动重发：' : '你发的这句话没确认送到，为避免重复执行没有自动重发：',
      quote: `「${text.length > 40 ? text.slice(0, 39) + '…' : text}」`,
      actions: [
        { id: 'resend', label: '重发', primary: true, title: '再发一次这句话' },
        { id: 'drop', label: '不发', title: '不再发送这句话' },
      ],
      done: handled[item.id] ? (handled[item.id] === 'resend' ? '已重发' : '已决定不发') : '',
    });
  }
  if (state.hotAttachFailed) {
    cards.push({
      kind: 'hot-attach-failed',
      key: `hot-attach-failed:${state.hotAttachFailed.at}`,
      title: '真实终端没能打开（这一轮还在回答）',
      desc: `${state.hotAttachFailed.error ? shortReason(state.hotAttachFailed.error, 60) + '。' : ''}可以等这一轮答完再用终端打开，或者现在就打开（会打断这一轮）。`,
      actions: [
        { id: 'cold-after-turn', label: '本轮结束后冷接', primary: true },
        { id: 'cold-now', label: '立即冷接（会打断）' },
      ],
      done: '',
    });
  }
  if (state.needsTerminal) {
    const command = state.needsTerminal.command;
    cards.push({
      kind: 'needs-terminal',
      key: `needs-terminal:${command}:${state.needsTerminal.at || 0}`,
      title: '这条需要在终端里做',
      desc: `${command ? command + ' ' : ''}在结构化会话里不支持，打开真实终端后可以直接输入。这条消息没有发出，原文已放回输入框。`,
      actions: [
        { id: 'takeover', label: '打开真实终端', primary: true },
        { id: 'dismiss', label: '不用了' },
      ],
      done: state.needsTerminal.done || '',
    });
  }
  return cards;
}

// 后台按钮（2026-12-21 新口径，替代设计 v2 §2.3 约束）：
// 所有「后台」按钮点击默认立即打开对应真实终端；按钮文案始终保持「后台」不变（label 为空）。
// 结构化会话在卡片里点「后台」→ 触发打开真实终端（open-pty）；真实终端已开着时点 = 切视图（卡片 ⇄ 真实终端），永不收终端、不打断回合；
// 2026-12-24：旁边不再放「⋯」，终端顶部也不再有「工作记录 / 真实终端」切换；低频项（左右并排、工作记录、收起真实终端）在「后台」右键菜单里。
function backstageClickAction(ch, { inBackstage = false } = {}) {
  const plain = { action: 'toggle', title: inBackstage ? '返回卡片视图' : '查看后台输出', pressed: inBackstage, label: '' };
  if (!ch || !ch.channel) return plain;
  if (!inBackstage && ch.openFailed) return { action: 'open-pty', to: 'force', pressed: false, label: '', title: '上次没打开成，点这里重新打开真实终端' };
  if (ch.channel === 'structured') {
    if (inBackstage) return { action: 'toggle', pressed: true, label: '', title: '回到卡片视图' };
    // 正在打开（或正在收起）时再点不重复发起，也不翻进工作记录。
    if (ch.busy) return { action: 'opening', pressed: false, label: '', title: '正在打开真实终端…' };
    return { action: 'open-pty', pressed: false, label: '', title: ch.working && ch.openInterrupts ? '立即打开真实终端（会中断正在进行的这一轮）' : '立即打开真实终端' };
  }
  if (!inBackstage) return { action: 'toggle', title: '回到真实终端（一直开着，切换不等待）', pressed: false, label: '' };
  return { action: 'toggle', title: '回到卡片（真实终端保持开着，不打断）', pressed: true, label: '' };
}

// 「后台」右键菜单里的真实终端管理项：结构化时没有（点「后台」就是打开）；登记了本轮结束后打开时给「取消」和「立即打开」；
// 交接中 / 交接失败时给「强制用终端打开」。真实终端开着时给「收起真实终端」（离开 3 分钟也会自动收起）；
// 登记了本轮结束后收起时给「不收起了」和「立即收起」。
// 返回 [{ to, label, desc, info }]，to 交给 openRealTerminalFromMenu（'cancel' 撤掉延后）；info 进条目旁的 ⓘ 悬停说明。
// CodeAgent 终端里发的话按终端自身的权限档（v2.1 R1：TUI 每回合固定完全放开），卡片里发的按卡片所选档。
const CODEAGENT_PERMISSION_INFO = '卡片里发的话按卡片里选的权限档；在真实终端里发的话按终端自身的权限档（完全放行）。';
function realTerminalMenuItems(ch) {
  if (!ch || !ch.channel) return [];
  const info = ch.family === 'codeagent' ? CODEAGENT_PERMISSION_INFO : '';
  if (ch.forceAvailable) return [{ to: 'force', label: '强制用终端打开', desc: '切换卡住时用：不排队，直接用同一个会话在真实终端里打开', info }];
  if (ch.channel !== 'structured') {
    if (ch.busy) return [];
    if (ch.deferred && ch.takeoverTo === 'send-now') return [];
    if (ch.deferred) return [
      { to: 'cancel', label: '不收起了，继续留在真实终端', desc: '已登记：这一轮答完会收起真实终端', info: '' },
      { to: 'structured-now', label: '立即收起真实终端', desc: '会打断正在进行的这一轮', info: '' },
    ];
    return [{ to: 'structured', label: '收起真实终端', desc: '离开终端 3 分钟也会自动收起；这一轮在跑时等它结束', info }];
  }
  if (ch.terminalDeferred) return [
    { to: 'cancel', label: '取消「本轮结束后打开真实终端」', desc: '已登记：这一轮答完会自动打开真实终端', info: '' },
    { to: 'pty-now', label: '立即打开真实终端', desc: '会打断正在进行的这一轮', info },
  ];
  return [];
}

// 终端按键被主进程拦下（channel-input-dropped）：主进程给的原因是整句中文（交接中、写权没存盘、登记失败等），直接展示；
// 没给原因才用通用说法。
function inputDroppedText(payload) {
  const reason = typeof payload?.reason === 'string' ? payload.reason.trim() : '';
  return reason || '此刻由卡片在写，这几下按键没有送进终端，稍后再试';
}

// 按键被拦的常驻灰字（取代每 10 秒一次的 toast）：被拦时记下原因，输入栏状态行显示；
const INPUT_DROPPED_HOLD_MS = 6000;
// 灰字的 holdMs 倒计时从「这个会话被看到」起算：按键被拦时会话不在眼前（visible: false），
// 先挂着不计时，等切回来第一次画状态行（textFor 带 visible: true）才开始倒计时，切回来仍能看到原因。
function createInputDroppedNotes({ holdMs = INPUT_DROPPED_HOLD_MS, now = () => Date.now() } = {}) {
  const notes = new Map();
  return {
    note(sessionId, payload, { writable = false, visible = true } = {}) {
      if (!sessionId) return '';
      const text = inputDroppedText(payload);
      notes.set(String(sessionId), { text, at: visible ? now() : null, writableAtNote: !!writable });
      return text;
    },
    // writable：终端此刻是否已恢复可输入；visible：这个会话此刻是否在眼前。可输入或看到后过期都清掉并返回空串。
    textFor(sessionId, { writable = false, at = now(), visible = true } = {}) {
      const key = String(sessionId || '');
      const entry = notes.get(key);
      if (!entry) return '';
      if (writable && !entry.writableAtNote) { notes.delete(key); return ''; }
      if (entry.at == null) {
        if (!visible) return entry.text;
        entry.at = at;
      }
      if (at - entry.at >= holdMs) { notes.delete(key); return ''; }
      return entry.text;
    },
    clear(sessionId) { notes.delete(String(sessionId || '')); },
  };
}

// 用户自己决定不发的（撤回排队气泡 cancelled；「可能没送到」卡上点「不发」dropped）不是「没发出」：
// 不画回执、不放回输入框、不挂重发条（2026-12-15：后者曾挂出「消息没发出去：dropped」虚警）。
function settledWithdrawn(payload) {
  return payload?.outcome === 'dropped' && ['cancelled', 'dropped'].includes(payload?.result?.error);
}

module.exports = {
  inputDroppedText,
  createInputDroppedNotes,
  INPUT_DROPPED_HOLD_MS,
  settledWithdrawn,
  backstageClickAction,
  realTerminalMenuItems,
  CODEAGENT_PERMISSION_INFO,
  STALE_OUTPUT_MS,
  toolRunning,
  canCheckSilence,
  hasOwnWatch,
  sidebarChannelNote,
  PENDING_HINT,
  formatAge,
  shortReason,
  isStructuredSession,
  channelFamilyOf,
  HANDOFF_ETA_SEC,
  normalizeEvent,
  createChannelStateStore,
  deriveChannelStatus,
  deriveChannelDecisions,
  composeStatusText,
  channelStatusAction,
  channelSecondaryAction,
  nativeStatusNotice,
  liteStepNotice,
  channelOf,
  lastOutputAt,
};
