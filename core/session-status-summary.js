'use strict';

const {
  RUNTIME_COMPLETED,
  RUNTIME_DORMANT,
  RUNTIME_FAILED,
  RUNTIME_RUNNING,
  RUNTIME_STARTING,
  RUNTIME_WAITING,
  RUNTIME_UNKNOWN,
  getSessionRuntimeTruth,
} = require('./session-runtime-truth.js');
const { hasStreamDisconnectIssue } = require('./stream-disconnect.js');
const { companyEffortLevels } = require('./api-source-route');
const { sessionNeedsUserInput } = require('./session-attention-state.js');
// 问题摘要的截断规则复用问题导航条的那个纯函数，不另写一份。
// （它只导出函数，模块加载时不碰 DOM；本文件也只被渲染进程加载。）
const { normalizeQuestionSummary } = require('../renderer/card-question-navigator.js');

function baseKind(session) {
  return String(session && session.kind || '').replace(/-resume$/i, '').toLowerCase();
}

function sessionModelLabel(session) {
  const model = session && session.currentModel;
  if (!model || typeof model !== 'object') return '';
  return String(model.id || model.displayName || '').trim();
}

function sessionEffortLabel(session) {
  const kind = baseKind(session);
  if (session?.runtimeBackend === 'acp' || session?.agentRuntime === 'pty' && kind === 'deepseek-acp') {
    const { acpThoughtOption, acpThoughtChoices } = require('./acp-model-catalog');
    const current = acpThoughtOption(session)?.currentValue;
    return acpThoughtChoices(session).find(o => o.value === current)?.name || current || '';
  }
  // CodeAgent 没传 --effort 时用的是它自己的默认档，Hub 不知道是哪档，不显示（不能套 Claude 的 max）。
  if (kind === 'codeagent') return String(session && session.effort || '').trim().toLowerCase();
  if (!['claude', 'codex', 'deepseek', 'deepseek-claude'].includes(kind)) return '';
  return String(session && session.effort || 'max').trim().toLowerCase();
}

function sessionSpeedLabel(session) {
  const kind = baseKind(session);
  if (session?.runtimeBackend === 'claude-stream-json') return require('./session-speed').speedControl(session).tier;
  if (kind === 'claude' || kind === 'deepseek-claude') {
    return session && session.fastMode === false ? 'standard' : 'fast';
  }
  if (kind === 'codex') {
    return String(session && session.codexSpeedTier || 'fast').trim().toLowerCase();
  }
  if (kind === 'deepseek') {
    const tier = String(session && session.codexSpeedTier || 'inherit').trim().toLowerCase();
    return tier === 'inherit' ? '' : tier;
  }
  return '';
}

function sessionContextLeft(session, options = {}) {
  const metrics = require('./unified-model-pool').resolveSessionContextMetrics(
    session,
    Object.prototype.hasOwnProperty.call(options, 'modelContextOverrides') ? options.modelContextOverrides : undefined
  );
  if (metrics.percent == null || !Number.isFinite(metrics.percent)) return null;
  return Math.max(0, Math.min(100, Math.round(100 - metrics.percent)));
}

// 通用会话摘要。群聊的成员行要在一行里说清「谁 · 什么模型 · 什么档」，
// 那是它唯一能显示模型名的地方，所以这一份保留 model / cwd 不动。
function buildSessionStatusSummary(session) {
  const model = sessionModelLabel(session);
  const effort = sessionEffortLabel(session);
  const speed = sessionSpeedLabel(session);
  const contextLeft = sessionContextLeft(session);
  const cwd = String(session && session.cwd || '').trim();
  const compact = [model, effort, speed].filter(Boolean).join(' · ');
  return {
    kind: baseKind(session),
    model,
    effort,
    speed,
    contextLeft,
    contextText: contextLeft == null ? '' : `Context ${contextLeft}% left`,
    cwd,
    compact,
    ariaLabel: [compact, contextLeft == null ? '' : `上下文剩余 ${contextLeft}%`, cwd]
      .filter(Boolean).join('，'),
  };
}

// T2 冷杉 v2 · 舞台状态行专用。模型名归 composer 底栏的 chip，工作目录归头部面包屑，
// 这里只留「这一轮跑起来会怎样」的实时量：思考档、速度档、上下文余量。
// 刻意另起一份而不是把字段从上面那份删掉：群聊和舞台是两种读者，共用一个对象
// 只会让下一次改动在两种读者之间赌一把 —— 舞台要瘦，群聊那一行反而必须带模型名。
function buildStageStatusSummary(session) {
  const effort = sessionEffortLabel(session);
  const speed = sessionSpeedLabel(session);
  const contextLeft = sessionContextLeft(session);
  const compact = [effort, speed].filter(Boolean).join(' · ');
  return {
    kind: baseKind(session),
    effort,
    speed,
    contextLeft,
    contextText: contextLeft == null ? '' : `Context ${contextLeft}% left`,
    compact,
    ariaLabel: [compact, contextLeft == null ? '' : `上下文剩余 ${contextLeft}%`]
      .filter(Boolean).join('，'),
  };
}


// ── Composer 底栏模型（T1 冷杉 v2）─────────────────────────────────────────
// 底栏三个「这条 prompt 怎么发」的决定：用什么模型、用多深的思考档、还剩多少预算。
// 全部是纯函数：渲染层只负责把结果画出来，判据在这里一处可测。

const COMPOSER_CTX_WARN_AT = 70;
const COMPOSER_CTX_DANGER_AT = 90;

// 上下文预算环。percent 是**已用**百分比（与 status-event 下发的 contextPct 同义），
// 与 card-session-status 的 ctx 读同一个字段，不另起一套算法。
// 当用户为当前 provider + modelId 配置了可选自定义上下文窗口覆盖时，立即按该上限重算百分比；清空即还原内置值。
function composerContextRing(session, options = {}) {
  const metrics = require('./unified-model-pool').resolveSessionContextMetrics(
    session,
    Object.prototype.hasOwnProperty.call(options, 'modelContextOverrides') ? options.modelContextOverrides : undefined
  );
  const raw = metrics.percent == null ? NaN : Number(metrics.percent);
  if (!Number.isFinite(raw)) {
    if (Number(session?.contextUsed) > 0) return { visible: true, percent: null, level: 'ok', title: '上下文窗口未知', ariaLabel: '上下文窗口未知' };
    return { visible: false, percent: null, level: 'ok', title: '', ariaLabel: '' };
  }
  const percent = Math.max(0, Math.min(100, Math.round(raw)));
  const level = percent > COMPOSER_CTX_DANGER_AT
    ? 'danger'
    : (percent >= COMPOSER_CTX_WARN_AT ? 'warn' : 'ok');
  const parts = [`上下文已用 ${percent}%`];
  const used = Number(session && session.contextUsed);
  if (Number.isFinite(used) && used > 0) parts.push(`约 ${used.toLocaleString()} tokens`);
  if (metrics.overridden && metrics.overrideWindow > 0) {
    parts.push(`自定义上下文上限 ${metrics.overrideWindow.toLocaleString()} tokens`);
  } else {
    const effective = Number(session && session.contextEffectiveMax);
    if (Number.isFinite(effective) && effective > 0) {
      parts.push(`运行时有效窗口 ${effective.toLocaleString()} tokens`);
    }
    const requested = Number(session && session.contextMax);
    if (Number.isFinite(requested) && requested > 0) {
      parts.push(`Hub 启动请求 ${requested.toLocaleString()} tokens`);
    }
  }
  return {
    visible: true,
    percent,
    level,
    title: parts.join('，'),
    ariaLabel: `上下文预算已用 ${percent}%`,
    ...(metrics.overridden ? { overridden: true, contextWindow: metrics.overrideWindow } : {}),
  };
}

function composerModelChip(session) {
  // （main/ipc/session-handlers.js runCodeAgentPick 也拒绝），这类会话照旧不放模型 chip。
  if (baseKind(session) === 'codeagent' && require('./auto-dispatch-rules').AUTO_PURPOSES.includes(session && session.purpose)) {
    return { visible: false, label: '', id: '', pending: '' };
  }
  const model = session && typeof session.currentModel === 'object' ? session.currentModel : null;
  const id = model ? String(model.id || '').trim() : '';
  const displayName = model ? String(model.displayName || '').trim() : '';
  // 徽章一直用 displayName 优先、id 兜底；chip 沿用同一口径，避免两处显示不同的名字。
  let label = displayName || id;
  const provider = session?.codeagentModelProvider || model?.provider;
  if (baseKind(session) === 'codeagent' && provider && label) {
    const rawLabel = session?.codeagentModelProviderLabel || model?.providerLabel || provider;
    const groupLabel = require('./codeagent-model-choice').providerDisplayLabel(provider, rawLabel);
    const suffix = ` · ${rawLabel}`;
    if (label.endsWith(suffix)) label = label.slice(0, -suffix.length);
    if (!label.endsWith(` · ${groupLabel}`)) label += ` · ${groupLabel}`;
  }
  const pending = session && session._modelSwitchPending
    ? String(session._modelSwitchPending.label || session._modelSwitchPending.id || '').trim()
    : '';
  return { visible: !!label, label, id, pending };
}

// 思考档 chip 只对**实测**支持该能力的 CLI 渲染。
//   - Codex 系：档位按模型走，由调用方读 ~/.codex/models_cache.json 后传进来
//     （core/codex-model-catalog.js 的 describeCodexModelTuning）。写死一份必然
//     给某些模型多出或少掉档位 —— gpt-5.6-sol 到 ultra，gpt-5.5 只到 xhigh。
//     （claude-native:set-effort），档位由调用方传入，和 Codex 一样可点；
//     PTY 会话没有这条通路，只显示不可点，不新造一条写 PTY 的路径。
//   - DeepSeek 走的是 Codex 运行时但另一套模型目录，本轮按只读处理，不假装能改。
//   - Gemini / Kimi / PowerShell：没有这个概念，直接不渲染。
// 网关里声明支持 anthropic 接口（原样直通 /v1/messages）的模型。每秒重画都会问，缓存 60 秒；读不到返回 null（不据此隐藏）。
let _gatewayNative = { at: 0, ids: null };
function gatewayNativeModels(now = Date.now()) {
  if (now - _gatewayNative.at < 60000) return _gatewayNative.ids;
  let ids = null;
  try { ids = require('./api-gateway').nativeMessages(require('./data-dir').getHubDataDir()); } catch (_) { ids = null; }
  _gatewayNative = { at: now, ids: Array.isArray(ids) ? ids : null };
  return _gatewayNative.ids;
}

// 推理档选了也进不了模型请求的线路（2026-12-06 逐后端核对；12-07 R1 放开 Codex 公司模型透传 low/medium/high），返回原因；这些线路不显示推理选择框。
//   - Codex / Claude Code / DSH 走部门 API 网关且要转 chat 接口：转换时 thinking / reasoning_effort 字段被删掉（company-proxy/gateway-provider.mjs）。
//     Claude Code 用网关里支持 anthropic 接口的模型时原样直通，推理档照传，不隐藏。
function effortIgnoredReason(session, options = {}) {
  const kind = baseKind(session);
  const gateway = (session?.companyRoute === 'proxy' && session?.companyUpstream === 'gateway')
    || (kind === 'codex' && /[\\/]codex-api-gateway(?:-[a-z0-9_]+)?[\\/]sessions[\\/]?$/.test(session?.codexSessionsRoot || ''));
  // Claude Code 对 Haiku 4.5 不发推理档，只发固定思考预算（2026-12-06 本机抓 Claude Code 2.1.322 请求体实测）。
  if (kind === 'claude' && /haiku/i.test(String(session?.currentModel?.id || ''))) return 'Haiku 不支持推理档，Claude Code 不会把它发给模型';
  if (!gateway) return '';
  if (kind === 'codex') return 'Codex 走部门 API 网关时请求转成 chat 接口，推理档会被去掉';
  if (kind === 'deepseek-acp') return 'DSH 走部门 API 网关时请求转成 chat 接口，推理档会被去掉';
  if (kind === 'claude') {
    const native = Array.isArray(options.gatewayNativeModels) ? options.gatewayNativeModels : gatewayNativeModels();
    const model = String(session?.currentModel?.id || '').trim().toLowerCase();
    if (native && model && !native.some(id => String(id).toLowerCase() === model)) return '这个模型经部门 API 网关转成 chat 接口，推理档会被去掉';
  }
  return '';
}

function composerThinkingChip(session, options = {}) {
  const kind = baseKind(session);
  const label = sessionEffortLabel(session);
  const hidden = { visible: false, label: '', interactive: false, options: [] };
  const ignored = effortIgnoredReason(session, options);
  if (ignored) return { ...hidden, ignoredReason: ignored };
  if (session?.runtimeBackend === 'acp' || session?.agentRuntime === 'pty' && kind === 'deepseek-acp') {
    const choices = require('./acp-model-catalog').acpThoughtChoices(session);
    return choices.length ? { visible: true, label: label || '模型默认', interactive: true, options: choices.map(o => o.value) } : hidden;
  }
  if (!label) return hidden;
  const ptyClaude = kind === 'claude' && require('./agent-runtime-mode').isPtyAgentSession(session);
  if (kind === 'codex' || session?.runtimeBackend === 'claude-stream-json' || ptyClaude) {
    const supported = Array.isArray(options.supportedEfforts)
      ? options.supportedEfforts.map(value => String(value || '').trim().toLowerCase()).filter(Boolean)
      : [];
    if (!supported.length) return hidden;
    // Claude Code / Codex 走公司模型（本机代理转 chat）：代理只认 low / medium，其余一律按 high（company-proxy/adapters.mjs），
    // 只给这三档，免得 xhigh、max 看着能选、实际和 high 一样。网关直通的模型原样转发，不收窄。
    const levels = companyEffortLevels(session);
    if (levels) {
      const proxied = supported.filter(value => levels.includes(value));
      // 历史会话可能保存了无法下发的档位。只提示重选，不改用户配置。
      const shown = !session.effort ? '模型默认' : proxied.includes(label) ? label : '重新选择';
      return proxied.length ? { visible: true, label: shown, interactive: true, options: proxied } : hidden;
    }
    return { visible: true, label, interactive: true, options: supported };
  }
  return { visible: true, label, interactive: false, options: [] };
}

function buildComposerRailModel(session, options = {}) {
  return {
    kind: baseKind(session),
    model: composerModelChip(session),
    thinking: composerThinkingChip(session, options),
    context: composerContextRing(session, options),
  };
}

// ── Composer 状态行（T1 冷杉 v2）──────────────────────────────────────────
// 舞台头部的状态徽章和 composer 状态行说的是同一件事，所以 runtime 结论由渲染层
// 用 deriveSessionRuntimeStatus 算**一次**再传进来，这里只负责把它折成四档展示态。
// 复制一份判据 = 两个地方迟早说出互相矛盾的话，这里刻意不那么做。

const COMPOSER_STATUS_READY = 'ready';
const COMPOSER_STATUS_WORKING = 'working';
const COMPOSER_STATUS_WAITING = 'waiting';
const COMPOSER_STATUS_DEAD = 'dead';

// 状态行要的是「38s」这种口语时长，不是头部徽章的 mm:ss 计时器。
function formatRuntimeSeconds(value) {
  const totalSeconds = Math.max(0, Math.floor((Number(value) || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds ? `${minutes}m${String(seconds).padStart(2, '0')}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`;
}

// CLI 把选项摆成编号行时（「1. 是，继续 / 2. 先看 diff」）解析成快捷答复。
// 解析不出来就返回空数组 —— 宁可不给 chip，也不要造一个用户点了会答错的按钮。
// 只有一条候选不算选择题，同样不渲染。
function parseQuickReplyOptions(text, { max = 4, maxLength = 18 } = {}) {
  const seen = new Set();
  const options = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const match = rawLine.match(/^\s*(?:[>›❯▶*-]\s*)?(\d{1,2})\s*[.)、．]\s*(.+?)\s*$/);
    if (!match) continue;
    const label = String(match[2])
      .replace(/\s*\(default\)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!label || label.length > maxLength) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    options.push(label);
    if (options.length >= max) break;
  }
  return options.length >= 2 ? options : [];
}

// 把编号选项行从问题正文里摘掉，剩下的才是「AI 到底在问什么」。
function stripQuickReplyLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:[>›❯▶*-]\s*)?\d{1,2}\s*[.)、．]\s+\S/.test(line))
    .join('\n')
    .trim();
}

function composerStateFor(runtimeState, { needsRespond = false, disconnected = false } = {}) {
  // 断开优先于一切：休眠会话上残留的 waitingText 不该冒充「在等你回答」，
  // 那会让用户对着一个收不到消息的会话打字。
  if (disconnected || runtimeState === RUNTIME_DORMANT || runtimeState === RUNTIME_FAILED) {
    return COMPOSER_STATUS_DEAD;
  }
  if (needsRespond || runtimeState === RUNTIME_WAITING) return COMPOSER_STATUS_WAITING;
  if (runtimeState === RUNTIME_STARTING || runtimeState === RUNTIME_RUNNING) return COMPOSER_STATUS_WORKING;
  return COMPOSER_STATUS_READY;
}

function composerRunStartedAt(session, truth) {
  return Number(truth && truth.startedAt)
    || Number(session && session.runStartedAt)
    || Number(session && session.cardWorkingSince)
    || 0;
}

/**
 * Composer 状态行的展示模型。纯函数：同样的输入永远给同样的结果。
 *
 * @param {object} session
 * @param {object} options
 * @param {object} options.runtime  渲染层 deriveSessionRuntimeStatus 的结果（必填，
 *   保证 composer 和舞台头部读的是同一个结论）。
 * @param {{waiting:boolean, reason?:string, text?:string}|null} options.liveQuestion
 *   现有问题检测（terminal-activity-monitor 的 isWaitingForUser）在当前终端画面上的结果。
 *   会话级的 attention 信号目前只有 Claude 会点亮，Codex 那条路径不调用它，
 *   所以 composer 额外接受一份**当前画面**的检测结果作为补充证据。
 * @returns {{ state, text, detail, quickReplies, action, canStop, runtime }}
 */
function buildComposerStatusModel(session, options = {}) {
  const native = require('./codex-native-runtime.js').isNativeSession(session);
  const now = Number(options.now) || Date.now();
  const runtime = options.runtime;
  if (!runtime || typeof runtime !== 'object') {
    throw new Error('buildComposerStatusModel requires the derived runtime status');
  }
  const truth = getSessionRuntimeTruth(session, { now });
  // ACP 卡片正在启动（还没连上、没有回合）：说清在做什么、已用多久，停止按钮可取消这次启动（AcpSession.cancelStart）。
  // 以前这段时间显示成红色「状态待核对」，用户以为坏了（绝不「没有响应」铁律）。
  const acpStarting = session?.runtimeBackend === 'acp' && session.nativeRuntime?.connection === 'connecting'
    && !session.nativeRuntime.turnId && !(session.nativeRuntime.requests || []).length;
  if (acpStarting) {
    const since = Number(session.nativeRuntime.connectingSince) || 0;
    const waited = since > 0 && now >= since ? now - since : 0;
    const provider = runtime.provider || 'AI';
    return { state: COMPOSER_STATUS_WORKING,
      text: `正在启动 ${provider}…${waited >= 1000 ? ' 已用 ' + formatRuntimeSeconds(waited) : ''}`,
      detail: waited >= 15000 ? '电脑很忙或第一次启动时会慢一些；点停止可取消' : '',
      // startCancel：启动阶段运行态的可信度还低，输入框凭这个标记照样亮出停止按钮（取消这次启动）。
      quickReplies: [], action: null, canStop: true, startCancel: true, runtime };
  }
  // CodeAgent 卡片没跟上后台（#3050/#2912）：后台在另一个对话号上出字，卡片核实不了是不是同一段对话，不自动接；原处给「重新接上」。
  // 有待答的审批 / 选择题、或提交结果不明时让位（R19 P1-3）：那些更要紧，换号提示等它们处理完再显示。
  // 休眠、正在停止、状态待核对时也让位（R19 复审 Gemini P1-1）；停止按钮按「这一轮真在跑」亮，不按残留的 turnId。
  if (session?.runtimeBackend === 'acp' && session.nativeRuntime?.cardBehind && session.nativeRuntime.connection === 'connected'
      && session.status !== 'dormant' && !session._resumePending
      && !(session.nativeRuntime.requests || []).length && session.nativeRuntime.submission?.status !== 'unknown'
      && truth.cancellation?.status !== 'pending' && truth.state !== 'unknown') {
    return { state: COMPOSER_STATUS_WAITING, text: '卡片没跟上后台', detail: '后台有新输出，卡片没收到；点「重新接上」只重连这个会话，记录不丢、不重发',
      quickReplies: [], canStop: ['starting', 'running', 'waiting'].includes(truth.state), runtime, action: { kind: 'rejoin-backstage', label: '重新接上' } };
  }
  if(session?.runtimeBackend==='codex-app-server' && session.nativeRuntime?.connection==='disconnected'
      && session.nativeRuntime.observation?.state==='reconnecting') {
    const prolonged=now-session.nativeRuntime.observation.since>=30000;
    return {state:prolonged?COMPOSER_STATUS_WAITING:'syncing',text:prolonged?'同步连接暂不可用':'正在恢复同步',
      detail:'',quickReplies:[],canStop:false,runtime,
      action:prolonged?{kind:'reconnect',label:'核对连接'}:null};
  }
  if (session?.runtimeBackend === 'claude-stream-json') {
    const snapshot = session.nativeRuntime || {};
    // A quota wait outranks the `failed` line it grew out of: the turn did fail,
    // but what the user needs to know is that it is scheduled to continue and
    // when. A wait nobody can see is the failure mode this feature exists to
    // avoid, so it gets the status line and its own two buttons.
    if (snapshot.quotaWait) {
      const wait = require('./claude-quota-watchdog').describeQuotaWait(snapshot.quotaWait, now);
      if (wait) {
        // The ■ button doubles as "取消自动继续" here. Stopping something that
        // is about to happen is the same gesture as stopping something running,
        // and reusing it keeps one stop affordance instead of two.
        return { state: snapshot.quotaWait.status === 'stale' ? COMPOSER_STATUS_DEAD : COMPOSER_STATUS_WAITING,
          text: wait.text, detail: wait.detail, quickReplies: [],
          action: wait.canResume ? { kind: 'quota-resume-now', label: '现在继续' } : null,
          canStop: wait.canCancel, stopIntent: 'quota-cancel', runtime };
      }
    }
    // Work in flight (starting/running) takes the shared working line, the same
    // "Claude 正在工作 · 12s" Codex shows. Only states that need the user or
    // report a result get a Claude-specific message here.
    // reason 是 Hub 的连接状态说明，不代表 Claude 提供了历史读取进度。
    const connecting = snapshot.connection !== 'disconnected' && snapshot.connection !== 'connected';
    const loadingText = connecting && snapshot.reason ? String(snapshot.reason) : '';
    // 连上了却仍是 unknown，说的是「上一轮提交没有结论」，不是连接没回应。
    // 2026-09-22 实测：一个 20.1 MB 的会话 2388 ms 就 initialize 完成，界面却一直
    // 念「等待连接响应」，detail 还被清空 —— 用户只能干等一个永远不会变的字。
    // 这里把真实原因念出来并给一个按钮，剩下的自动核对在 ClaudeNativeSession 里做。
    const stalled = snapshot.state === 'unknown' && snapshot.connection === 'connected';
    // 一条提交拿不到「收到」证据、写入者却还活着：直接发下一条，Main 会自动恢复，
    // 用不着人核对（2026-09-24 用户决定不再为此弹提示）。只说事实，不给按钮、不亮警示色。
    const unconfirmedSend = stalled && !snapshot.cancellation
      && (snapshot.submission?.sendStatus || snapshot.submission?.status) === 'unknown';
    const labels = { unknown: snapshot.connection === 'disconnected' ? '连接已断开'
        : unconfirmedSend ? 'Claude 未确认收到上一条，可直接继续发送'
        : stalled ? '上次任务状态待核对' : (loadingText || '等待连接响应'),
      waiting: 'Claude 在等你回答', failed: '本轮执行失败', interrupted: '已停止' };
    if (labels[snapshot.state]) {
      // New composer sends recover in Main; no manual receipt-review action.
      return { state: snapshot.state === 'interrupted' || unconfirmedSend ? COMPOSER_STATUS_READY
          : snapshot.state === 'failed' ? COMPOSER_STATUS_DEAD : COMPOSER_STATUS_WAITING,
        text: labels[snapshot.state],
        detail: snapshot.state === 'waiting'
          ? (snapshot.requests || []).map(require('./claude-native-runtime').claudeRequestSummary).join('; ') || snapshot.reason || ''
          : unconfirmedSend ? ''
          : stalled ? snapshot.reason || ''
            : snapshot.state === 'unknown' ? '' : snapshot.reason || '',
        quickReplies: [],
        // 核对只读原生历史、只做「不重发」的登记，所以可以是一个按钮；
        // 它不会替用户重发旧消息，也不会把旧任务说成成功。剩下需要它的只有
        // 群聊/无人值守席位的关卡和一次没确认的停止。
        action: stalled && !unconfirmedSend ? { kind: 'claude-reconcile', label: '核对上次任务' } : null,
        canStop: snapshot.connection === 'connected' && (snapshot.state === 'waiting' || unconfirmedSend), runtime };
    }
  }
  const liveQuestion = !native && session?.runtimeBackend !== 'claude-stream-json' && options.liveQuestion && options.liveQuestion.waiting
    ? options.liveQuestion
    : null;
  // 「等你响应」的判据与 respond-pill 完全一致（sessionNeedsUserInput），
  // 区别只在 pill 会跳过当前会话 —— composer 说的就是当前会话，所以不跳过。
  // liveQuestion 是同一件事的第二个证据来源，两者取或。
  const needsRespond = sessionNeedsUserInput(session) || !!liveQuestion;
  const disconnected = native ? truth.state === 'unknown' || truth.connection === 'disconnected' : hasStreamDisconnectIssue(session);
  // A failed provider turn does not terminate a PTY. Its prompt remains usable;
  // only process loss / a transport issue warrants a reconnect action.
  const livePtyFailure = session?.agentRuntime === 'pty' && !session._processLost
    && session.status !== 'dormant' && truth.state === 'failed';
  const state = (native || livePtyFailure) && truth.state === 'failed' && !disconnected
    ? COMPOSER_STATUS_READY : composerStateFor(runtime.state, { needsRespond, disconnected });
  const provider = runtime.provider || 'AI';

  if (state === COMPOSER_STATUS_WORKING) {
    if (truth.cancellation?.status === 'pending') return {
      state, text:`${provider} 正在停止`, detail:truth.evidence || '',
      quickReplies:[], action:null, canStop:false, runtime,
    };
    const startedAt = composerRunStartedAt(session, truth);
    const elapsed = startedAt > 0 && now >= startedAt ? formatRuntimeSeconds(now - startedAt) : '';
    const apiRetry = session?.runtimeBackend === 'claude-stream-json'
      ? require('./claude-native-runtime').claudeApiRetrySummary(session.nativeRuntime) : '';
    // Before the model streams there is no startedAt; the wait the user feels
    // runs from the send, so count from there.
    const submittedAt = Number(session?.nativeRuntime?.submission?.submittedAt) || 0;
    const waited = apiRetry && !elapsed && submittedAt > 0 && now >= submittedAt ? formatRuntimeSeconds(now - submittedAt) : '';
    return {
      state,
      // 引擎自动重试中不写进状态行（2026-11-24 提示大清理：重试最后成功就什么都不显示，放弃了才由会话里的报错卡说一行）；
      // 只保留「已等 N 秒」让人知道没卡住，重试详情放悬停（retryNote → 状态行 title）。
      retryNote: apiRetry,
      text: apiRetry && require('./claude-native-runtime').structuredConnectionRetryLine(session) ? `${provider} ${require('./claude-native-runtime').structuredConnectionRetryLine(session)}${elapsed || waited ? ' · 已等 '+(elapsed || waited) : ''}`
        : apiRetry ? `${provider} 正在工作${elapsed || waited ? ' · 已等 '+(elapsed || waited) : ''}`
        : truth.state === 'starting' && ['codex-app-server','claude-stream-json'].includes(session?.runtimeBackend)
        ? `${provider} ${['accepted','confirmed'].includes(session.nativeRuntime?.submission?.status || session.nativeRuntime?.submission?.sendStatus) ? '已收到 · 等待输出' : '正在提交'}${elapsed ? ' · '+elapsed : ''}`
        : elapsed ? `${provider} 正在工作 · ${elapsed}` : `${provider} 正在工作`,
      detail: runtime.visibleDetail || '',
      quickReplies: [],
      action: null,
      canStop: true,
      runtime,
    };
  }

  if (state === COMPOSER_STATUS_WAITING) {
    const raw = String(
      (native ? truth.evidence : (session && session.waitingText) || (liveQuestion && liveQuestion.text)) || runtime.detail || '',
    ).trim();
    const quickReplies = native ? [] : parseQuickReplyOptions(liveQuestion ? liveQuestion.screen || raw : raw);
    // 选项行属于「快捷答复」那一行，不该再挤进问题摘要里念一遍。
    const question = quickReplies.length ? stripQuickReplyLines(raw) : raw;
    const summary = question ? normalizeQuestionSummary(question, 48) : '';
    return {
      state,
      text: summary ? `${provider} 在等你回答：「${summary}」` : `${provider} 在等你回答`,
      detail: '',
      quickReplies,
      action: null,
      canStop: native,
      runtime,
    };
  }

  if (state === COMPOSER_STATUS_DEAD) {
    if (session?.runtimeBackend === 'codex-app-server' && runtime.state !== RUNTIME_DORMANT) return {
      state, text: truth.connection === 'disconnected' ? '连接已断开' : '等待连接响应',
      detail:'',quickReplies:[],canStop:false,runtime,action:null,
    };
    // ACP 卡片这次启动没成功（取消或超时，从没接上会话）：直说「没有启动」，按钮就是重新启动。
    const acpNeverStarted = session?.runtimeBackend === 'acp' && !session.nativeRuntime?.threadId
      && /^(?:已取消启动|.+ 启动超时：)/.test(String(session.nativeRuntime?.reason || ''));
    if (native && runtime.state !== RUNTIME_DORMANT) return {
      state, text: acpNeverStarted ? `${provider} 没有启动` : truth.state === 'unknown' ? `${provider} 状态待核对` : `${provider} 连接已断开`,
      detail: truth.evidence || '', quickReplies: [], canStop: false, runtime,
      action: acpNeverStarted ? { kind:'reconnect', label:'重新启动' }
        : ['codex-app-server','acp','claude-stream-json'].includes(session.runtimeBackend) ? { kind:'reconnect', label:'核对连接' } : null,
    };
    const issue = session && session.connectionIssue;
    const lost = session && session._processLost;
    const reason = String(
      // CLI 进程真的没了是最具体的一条事实，优先念它；否则会被
      // 笼统的“会话已休眠”盖掉，用户分不清是自己收的还是崩的。
      (lost && lost.reason)
      || (disconnected && issue && (issue.reason || issue.detail))
      // 休眠不是故障，它的 detail 是一句操作提示（「点击会话可恢复原生 CLI」），
      // 拿来当断开原因念出来是答非所问。
      || (runtime.state === RUNTIME_DORMANT ? '会话已休眠' : '')
      || runtime.detail
      || (session && (session.lastError || session.error || session.spawnError))
      || '',
    ).replace(/\s+/g, ' ').trim().slice(0, 60);
    return {
      state,
      text: reason
        ? `会话已断开（${reason}）· 重连后可继续`
        : '会话已断开 · 重连后可继续',
      detail: '',
      quickReplies: [],
      action: { kind: 'reconnect', label: '重连' },
      canStop: false,
      runtime,
    };
  }

  if (runtime.state === RUNTIME_UNKNOWN) return {
    state: 'unknown', text: '状态未知', detail: '', quickReplies: [],
    action: null, canStop: false, runtime,
  };
  // 就绪：runtime.meta 在 COMPLETED 下就是 formatCompletionAge 的结果（「2 分钟前」）。
  const age = runtime.state === RUNTIME_COMPLETED ? String(runtime.meta || '').trim() : '';
  // 点开会话会把失败「看过」（truth 改成 idle / user-acknowledged-failure，侧栏借此退出「运行异常」分组），
  // 但 CLI 仍是退出状态，输入框上方的提示和「重连」要留到重连、新一轮或用户点 × 为止。
  const acknowledgedFailure = truth.state === 'idle' && truth.source === 'user-acknowledged-failure' && !!session?.lastFailure;
  const livePty = session?.agentRuntime === 'pty' && !session._processLost && session.status !== 'dormant';
  const failure = ((native || livePtyFailure) && truth.state === 'failed') || ((native || livePty) && acknowledgedFailure)
    ? composerFailureNotice(session, truth, options) : null;
  return {
    state: COMPOSER_STATUS_READY,
    text: native && truth.state === 'interrupted' ? '上一轮已中断 · 可继续发送'
      : failure ? failure.title
      : age ? `已就绪 · ${age}完成上一轮` : '已就绪',
    // 失败原因不再常驻状态行（2026-11-27 失败提示降噪）：一句话 + 按钮，原文、时间、屏幕最后几行收进「详情」。
    detail: '',
    quickReplies: [],
    action: failure && failure.kind === 'cli-exited' ? { kind: 'reconnect', label: '重连' }
      : age ? { kind: 'scroll-latest', label: '查看上一轮 ↑' } : null,
    failure,
    canStop: false,
    runtime,
  };
}

// 失败原文是不是「没有 CodeAgent 权限，可先用免费模型」那一类（core/known-issues.js codeagent-session-no-access）。
function noAccessNotice(message) {
  if (!message) return null;
  let known = null;
  try { known = require('./known-issues').matchKnownIssue({ area: 'codeagent', details: message }); } catch { known = null; }
  return known && known.id === 'codeagent-session-no-access' && known.action ? known : null;
}

// 上一轮失败时输入框上方那条细提示。同一会话只有最新一次；用户点 × 关掉、或在设置里关了「显示执行失败提示」就不显示，
// 但失败本身照常记在侧栏状态和 window-events.log 里。新一轮开始后 truth 不再是 failed，提示自然消失。
function composerFailureNotice(session, truth, options = {}) {
  if (options.showFailNotice === false) return null;
  // lastFailure 只在 turn-failed-event 里写；别的路径的新失败会改 lastError，不一致时说明它是旧的，不拿来用。
  const raw = session && session.lastFailure && typeof session.lastFailure === 'object' ? session.lastFailure : null;
  const last = raw && raw.message === session.lastError ? raw : null;
  if (!last && truth.state !== 'failed') return null;
  const message = String(last && last.message || truth.evidence || session && session.lastError || '').trim();
  const cliExited = last ? last.kind === 'cli-exited' : /退出到系统终端/.test(message);
  const at = Number(last && last.at) || Number(truth.completedAt) || Number(truth.observedAt) || 0;
  const key = `${at}:${message}`;
  if (session && session.failNoticeDismissedKey === key) return null;
  // 账号没有 CodeAgent 权限 / 部门管控外部模型（2026-12-11）：状态行直接写那一句人话，旁边给「改用免费模型」按钮。
  const noAccess = cliExited ? null : noAccessNotice(message);
  return {
    kind: cliExited ? 'cli-exited' : 'turn-failed',
    title: cliExited ? 'CLI 已退出，点「重连」继续' : noAccess ? noAccess.title : '上一轮执行失败 · 可继续发送',
    ...(noAccess ? { freeModel: noAccess.action } : {}),
    at,
    key,
    message,
    tail: last && Array.isArray(last.tail) ? last.tail.slice(-4) : [],
  };
}

module.exports = {
  COMPOSER_CTX_DANGER_AT,
  COMPOSER_CTX_WARN_AT,
  COMPOSER_STATUS_DEAD,
  COMPOSER_STATUS_READY,
  COMPOSER_STATUS_WAITING,
  COMPOSER_STATUS_WORKING,
  baseKind,
  buildComposerRailModel,
  buildComposerStatusModel,
  buildSessionStatusSummary,
  buildStageStatusSummary,
  composerContextRing,
  composerModelChip,
  composerStateFor,
  composerThinkingChip,
  effortIgnoredReason,
  formatRuntimeSeconds,
  parseQuickReplyOptions,
  sessionContextLeft,
  sessionEffortLabel,
  sessionModelLabel,
  sessionSpeedLabel,
};
