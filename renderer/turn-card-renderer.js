const {
  guardMarkdownLocalPaths,
  restoreMarkdownLocalPaths,
} = require('./markdown-local-path-guard.js');
const {
  guardMarkdownMath,
  restoreMarkdownMath,
} = require('./markdown-math-guard.js');
const {
  buildTurnPresentation,
  normalizeToolActivity,
} = require('../core/turn-presentation.js');
const { renderImageAttachments, createCardDetailControls } = require('./card-detail-controls.js');
const { parseCardMarkdown } = require('./card-markdown.js');
const { chatAvatarSrc, USER_AVATAR_SRC } = require('./chat-avatar');
const { isCodeAgentKind } = require('../core/ai-kinds');
const { currentTurnModelLoad, patchTurnModelLoad } = require('./codeagent-turn-load');

// 回合没带 kind 时用会话的 kind。CodeAgent 落盘是 Claude 格式，解析出的回合带 kind:'claude'，
// 头像和名字仍以会话本身（CodeAgent）为准。
// 工具结果像是「授权等待超时」：同时提到授权/批准与超时。
function isPermissionTimeout(result) {
  const text = String(result || '').slice(0, 2000);
  return /permission|approval|authoriz|授权|批准/i.test(text) && /timed?\s*out|time-out|超时|expired/i.test(text);
}
function turnWithSessionKind(turn, sessionKind) {
  if (!sessionKind) return turn;
  const borrowed = isCodeAgentKind(sessionKind) && (turn.kind === 'claude' || turn.kind === 'claude-resume');
  return (!turn.kind || borrowed) ? { ...turn, kind: sessionKind } : turn;
}

function createTurnCardRenderer(options = {}) {
  const doc = options.document || document;
  const win = options.window || window;
  const state = options.state || win;
  const root = options.root || doc;
  const listeners = [];
  function listen(type, handler) { root.addEventListener(type, handler); listeners.push([type, handler]); }
  const overlay = () => options.container || doc.getElementById('msg-overlay');
  const nav = options.navigator || (win && win.navigator) || {};
  // All live Hub card surfaces share the native writer, verification and retries.
  // The browser fallback only serves standalone renderers without Hub services.
  const clipboardApi = typeof options.copyText === 'function' ? {
    async writeText(text) {
      const result = await options.copyText(text, { source: 'card-detail', silent: true });
      if (result && result.ok === false) throw new Error(result.reason || '复制失败');
    },
  } : nav.clipboard || { writeText: () => Promise.reject(new Error('剪贴板不可用')) };
  // 「复制 ▾」用：可带 html（复制为 HTML 同时写 text/html 与 text/plain）。
  // 独立渲染（没有 Hub 剪贴板服务）时用浏览器剪贴板；写不了 HTML 就如实回报只写了纯文本，不报「已复制 HTML」。
  const replyCopyText = typeof options.copyText === 'function'
    ? (text, extra) => options.copyText(text, { source: 'card-detail', silent: true, ...(extra || {}) })
    : async (text, extra) => {
      const ClipboardItem = win && win.ClipboardItem;
      if (extra?.html && ClipboardItem && typeof nav.clipboard?.write === 'function') {
        await nav.clipboard.write([new ClipboardItem({ 'text/html': new win.Blob([extra.html], { type: 'text/html' }),
          'text/plain': new win.Blob([text], { type: 'text/plain' }) })]);
        return { ok: true };
      }
      await clipboardApi.writeText(text);
      return { ok: true, htmlDropped: !!extra?.html };
    };
  const cssApi = options.CSS || (win && win.CSS) || {};
  const cssEscape = typeof cssApi.escape === 'function'
    ? (value) => cssApi.escape(String(value))
    : (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
  const marked = options.marked;
  const DOMPurify = options.DOMPurify;
  const renderMathInElement = typeof options.renderMathInElement === 'function'
    ? options.renderMathInElement
    : (win && typeof win.renderMathInElement === 'function' ? win.renderMathInElement : null);
  const formatAbsoluteTime = options.formatAbsoluteTime;
  const normalizeMarkdownPathBreaks = options.normalizeMarkdownPathBreaks;
  const escapeHtml = options.escapeHtml;
  const wrapPathLinksInElement = options.wrapPathLinksInElement;
  const getActiveSessionId = typeof options.getActiveSessionId === 'function' ? options.getActiveSessionId : () => null;
  const getSessionContext = typeof options.getSessionContext === 'function' ? options.getSessionContext : () => null;
  const onTurnPresentation = typeof options.onTurnPresentation === 'function' ? options.onTurnPresentation : null;
  const updateStreamingIndicator = typeof options.updateStreamingIndicator === 'function' ? options.updateStreamingIndicator : null;
  const getCodeAgentUsage = options.getCodeAgentUsage || (key => win.codeagentQuotaBar?.usageFor(key));
  const modelLoadNow = options.now || Date.now;
  const setModelLoadTimeout = options.setTimeout || setTimeout;
  const clearModelLoadTimeout = options.clearTimeout || clearTimeout;
  function refreshCardActions() {
    if (options.root) return;
    const cards = Array.from(overlay()?.querySelectorAll(':scope > .turn-card') || []);
    require('./card-prefix-fork').patchCardActions(cards, state._sessionTurns, getSessionContext);
  }
  function cardActionContext(container, sessionId) {
    return { sessionId, mainCard: !options.root && container === overlay() && !getSessionContext(sessionId)?.meetingId };
  }
  let modelLoadTimer = null, modelLoadQueued = false, disposed = false, modelLoadCard = null;
  function lastCardOf(container) {
    let node = container?.lastElementChild;
    while (node && !node.classList.contains('turn-card')) node = node.previousElementSibling;
    return node || null;
  }

  function refreshModelLoads() {
    clearModelLoadTimeout(modelLoadTimer); modelLoadTimer = null;
    if (disposed) return;
    const latest = lastCardOf(overlay());
    // 提示只会挂在最新一张上：只清上次挂过的那张，不逐张翻旧卡。
    if (modelLoadCard && modelLoadCard !== latest) { patchTurnModelLoad(modelLoadCard, null, doc); modelLoadCard = null; }
    if (!latest) return;
    const session = getSessionContext(latest.dataset.sessionId);
    const turn = state._sessionTurns?.get(latest.dataset.turnId);
    const hint = currentTurnModelLoad({ session, turn, isLatest: true,
      entry: isCodeAgentKind(session?.kind) ? getCodeAgentUsage(session.codeagentPoolAccount || 'personal') : null, now: modelLoadNow() });
    patchTurnModelLoad(latest, hint, doc);
    modelLoadCard = hint ? latest : null;
    if (hint) {
      modelLoadTimer = setModelLoadTimeout(refreshModelLoads, Math.max(1, hint.expiresAt - modelLoadNow() + 1));
      modelLoadTimer?.unref?.();
    }
  }
  function scheduleModelLoads() {
    if (modelLoadQueued || disposed) return;
    modelLoadQueued = true;
    queueMicrotask(() => { modelLoadQueued = false; refreshModelLoads(); });
  }

  // 助理回答的最后一行是 Hub 的收工回执，提问里就写明「这一行不会显示给用户」；多段回答和进展行同样处理。
  function stripAssistantReceipts(turn) {
    const { stripReceiptMarks } = require('./assistant-source-marks');
    const strip = list => Array.isArray(list)
      ? list.map(item => (item && typeof item.text === 'string' ? { ...item, text: stripReceiptMarks(item.text) } : item))
      : list;
    return { ...turn,
      ...(typeof turn.text === 'string' ? { text: stripReceiptMarks(turn.text) } : {}),
      ...(Array.isArray(turn.replySegments) ? { replySegments: strip(turn.replySegments) } : {}),
      ...(Array.isArray(turn.chatProcessMessages) ? { chatProcessMessages: strip(turn.chatProcessMessages) } : {}) };
  }

  function prepareTurnForRender(sessionId, turn, opts = {}) {
    const session = opts.session || getSessionContext(sessionId) || null;
    // 公司助理会话（core/company-assistant/service.js 的 purpose）：回答里带只给 Hub 看的标记——
    // 出处编号 [mail:…] 等换成「出处」标签（renderTurnCard 里做），收工回执 [助理回执:…] 这里就剥掉。
    const assistantMarks = session?.purpose === 'company-assistant';
    if (turn?.role === 'user') {
      const assistantContext=require('../core/assistant-context-display').assistantContextDisplay(turn.text,session?.purpose)
        ||require('../core/hub-assistant/delegated-prompt').delegatedPromptDisplay(turn.text);
      if(!turn.clientSubmissionId&&assistantContext?.clientSubmissionId)turn={...turn,clientSubmissionId:assistantContext.clientSubmissionId};
      const feedback = require('../core/native-feedback');
      const receiptAuthoritative = feedback.hasNativeReceipt(turn);
      // 结构化会话：主进程已对这条消息结算（renderer 记在 session.channelDelivered）时按结算画；CodeAgent / DSH 只有这一种回执。
      const structuredSettled = session?.channelPrimary === 'structured' && turn.clientSubmissionId
        ? session.channelDelivered?.[turn.clientSubmissionId] || null : null;
      // 手机 App 直接发来的话：按 Hub 记下的原文与时间认领，卡片头上标「手机」。
      const phoneOrigin = require('../core/phone-prompt-origin').matchesPhonePrompt({ ...turn, assistantContext },
        require('../core/phone-prompt-origin').promptsFor(sessionId));
      return { ...turn, simpleChat: true, stopped: require('./card-edit-resend').isStoppedUserTurn(turn, win.localStorage, sessionId),
        attachmentCwd: session?.cwd || opts.cwd || turn.attachmentCwd,
        assistantContext, ...(phoneOrigin ? { phoneOrigin: true } : {}), ...(assistantMarks ? { assistantSourceMarks: true } : {}),
        receiptAuthoritative, promptReceipt: structuredSettled
          ? feedback.promptReceipt(session, turn.clientSubmissionId, { authoritative: receiptAuthoritative, deliveryStatus: turn.deliveryStatus,
            local: { status: structuredSettled } }) || feedback.settledReceipt(structuredSettled)
          : feedback.promptReceipt(session, turn.clientSubmissionId,
          {authoritative: receiptAuthoritative, deliveryStatus: turn.deliveryStatus}),
        // 结构化会话：回执是时间旁的小标（正常 ✓，悬停看原回执）；其他会话照旧整行显示在气泡下面。
        ...(session?.channelPrimary === 'structured' ? { receiptCompact: true } : {}) };
    }
    if (!turn || turn.role !== 'assistant') return turn;
    if (assistantMarks) turn = stripAssistantReceipts(turn);
    let toolCalls = Array.isArray(turn.toolCalls) ? turn.toolCalls : [];
    const live = session && Array.isArray(session.liveToolActivities) ? session.liveToolActivities : [];
    if (live.length && session.livePresentationCardId === turn.id) {
      const merged = new Map();
      for (const tool of toolCalls.concat(live)) {
        const key = String(tool && (tool.id || tool.toolCallId || tool.callId) || `tool-${merged.size}`);
        merged.set(key, { ...(merged.get(key) || {}), ...tool });
      }
      toolCalls = Array.from(merged.values());
    }
    const presentationTurn = toolCalls === turn.toolCalls ? turn : { ...turn, toolCalls };
    const presentation = buildTurnPresentation(presentationTurn, {
      cwd: session && session.cwd || opts.cwd || null,
    });
    const shownKind = assistantKindFor(session, presentationTurn);
    // Claude 格式记录被改写成 deepseek 头像的回合，实际是 Claude Code 在答（旧 DeepSeek 会话），标识按它来（复审补点）
    const agentKind = presentationTurn.kind === 'claude' && shownKind !== presentationTurn.kind ? 'deepseek-legacy' : undefined;
    // 结构化会话的卡片实况（进行中的实况条 / Claude 卡内批准 / 改动文件 / 结束后的用量行），见 renderer/turn-live-status.js。
    // CodeAgent-Lite 也给（改动文件、diff、待办），由 liveCardModel 内部按 liteParity.toolDisplay 判定。
    const liveCard = session?.channelPrimary === 'structured' || session?.codeagentRunMode === 'serve' ? require('./turn-live-status').liveCardModel(presentationTurn, session) : null;
    return { ...presentationTurn, kind: shownKind, ...(agentKind ? { agentKind } : {}), simpleChat: true, presentation,
      assistantIdentity: session?.purpose === 'hub-assistant', ...(assistantMarks ? { assistantSourceMarks: true } : {}),
      ...(liveCard ? { liveCard } : {}) };
  }

  // 2026-10-12：DeepSeek 跑在 Claude Code 上时记录是 Claude 格式，解析出的回答身份是 claude；
  // 头像跟着会话走，显示 DeepSeek 自己的画像。
  function assistantKindFor(session, turn) {
    const sessionKind = String(session?.kind || '');
    if (!sessionKind || (turn.kind && turn.kind !== 'claude')) return turn.kind;
    return require('../core/ai-kinds').canonicalAiKind(sessionKind.replace(/-resume$/, '')) === 'deepseek' ? sessionKind : turn.kind;
  }

  function publishTurnPresentation(sessionId, turn) {
    if (!onTurnPresentation || !turn || turn.role !== 'assistant') return;
    try { onTurnPresentation(sessionId, turn.presentation || null, turn); }
    catch (error) { console.warn('[turn-card] onTurnPresentation failed:', error && error.message); }
  }

  const bridgeIpc = options.bridgeIpc !== undefined ? options.bridgeIpc : (() => { try { return require('electron').ipcRenderer; } catch { return null; } })();
  const bridgeDeps = {
    escapeHtml: value => escapeHtml(value), renderMarkdown: text => renderMarkdownPreservingLocalPaths(text),
    formatTime: ts => formatAbsoluteTime(ts), avatarSrc: (kind, model) => chatAvatarSrc(kind, { model }),
    postProcess: slot => { if (typeof wrapPathLinksInElement === 'function') wrapPathLinksInElement(slot, { sessionId: slot.closest('.turn-card')?.dataset.sessionId }); },
  };
  // 相邻的团队消息合并成一组（renderer/notice-groups.js，来源 3dea7fba）：公开版也带。
  const noticeGroups = require('./notice-groups').createNoticeGrouper({ doc, win, escapeHtml });
  if (!options.root) win._noticeGroups = noticeGroups;
  const bridgeThreads = { act: async () => {}, schedule: () => {} };
  if (!options.root) win._bridgeThreads = bridgeThreads;

  // 同一段文字的渲染结果缓存（2026-12-06 压测，见 renderer/render-throttle.js）：工作中的卡片每来一次工具活动就整卡重画，
  // 一轮几百次工具调用时每次都把几百条进展重新过 Markdown + DOMPurify。渲染只取决于文字本身，按文字缓存，只算新增的几条。
  // 改了 renderMarkdownUncached 里的解析或净化配置（marked 选项、DOMPurify 参数或 hook）时，必须让缓存失效（markdownCache.clear()）。
  const markdownCache = require('./render-throttle').createTextRenderCache(text => renderMarkdownUncached(text));
  function renderMarkdownPreservingLocalPaths(text) { return markdownCache(text); }
  function renderMarkdownUncached(text) {
    const mathGuard = guardMarkdownMath(normalizeMarkdownPathBreaks(text));
    const guard = guardMarkdownLocalPaths(mathGuard.text);
    const rawHtml = parseCardMarkdown(marked, guard.text);
    const sanitized = DOMPurify.sanitize(rawHtml, { ADD_ATTR: ['target', 'data-lang'] });
    const withPaths = restoreMarkdownLocalPaths(sanitized, guard);
    return restoreMarkdownMath(withPaths, mathGuard);
  }

// === Spec 1 v0.9.0 · 工具调用块 ===
// _sessionTurns: turnId -> turn object map. Initialized here so rerenderTurn
// works for T5 toggle even before T10 wires real session.turns data.
// T10 will populate this from session.turns[]; for now it's an empty map.
if (!state._sessionTurns) state._sessionTurns = new Map();
const _fullActivityTurns = new Set();
const detailControls = createCardDetailControls({
  document: doc, window: win, clipboard: clipboardApi, root: options.root,
  resolveTurn: card => state._sessionTurns.get(card?.dataset.turnId),
  resolveResult: element => {
    const card = element.closest('.turn-card'), turn = state._sessionTurns.get(element.closest('[data-turn]')?.dataset.turn || card?.dataset.turnId);
    const id = element.closest('[data-activity-id]')?.dataset.activityId;
    const activity = (turn?.toolCalls || []).map(normalizeToolActivity).find(a => a.id === id);
    if (!activity) throw new Error('未找到完整工具来源，请重新载入会话');
    if (activity.resultRef) {
      if (!options.readToolResult) throw new Error('当前视图无法读取完整工具来源');
      return options.readToolResult(activity.resultRef);
    }
    return activity.result;
  },
  openAttachment: options.openAttachment,
});
// 回答里的图片与 mermaid 图（renderer/card-media.js）：本地图片限会话工作目录，mermaid 离线渲染。
const cardMedia = require('./card-media').createCardMedia({
  document: doc, window: win, copyText: options.copyText,
  getCwd: sessionId => getSessionContext(sessionId)?.cwd || null,
  fetchRemoteImage: bridgeIpc ? url => bridgeIpc.invoke('card-media:fetch-remote-image', url) : null,
});

// === Spec 3 · UI 方案 E (CardCluster) — 工具簇 ===
// 多 tool 同 turn 合并显示：1 行 cluster summary 默认折叠，展开后是工具列表。
// 每行 tool 显示 [Name] [cmd-from-input]，因 tool_result 在 parser 跳过故无 stdout
// （留待 spec 3+ 关联 tool_use_id ↔ tool_result 后再展开单 tool 详情）。
// 替代了之前每个 tool 单独渲染成大块的方案（信息密度低）。
const _TOOL_CMD_KEYS = ['file_path', 'command', 'pattern', 'path', 'url', 'query'];
function _toolCmdFromInput(input) {
  if (!input || typeof input !== 'object') return '';
  for (const k of _TOOL_CMD_KEYS) {
    if (typeof input[k] === 'string' && input[k]) {
      return input[k].split('\n')[0].slice(0, 100);
    }
  }
  return '';
}
// Spec 3 · W9 / Spec 4 · 工具返回预览：渲染单条 tool row。
// 有 result 时用 <details>/<summary>/<pre> 折叠；summary 右侧加 👁 预览按钮 +
// 结果区头部带 toolbar（meta + 复制全文 + [postProcess 动态注入]展开按钮）。
// DOM 只承载前 50,000 字符；完整来源留在 turn，复制、分页查看和下载从来源读取。
// 超过 2,048 字符的预览默认折叠；较短 JSON 可格式化并高亮。
const _TOOL_RESULT_HARD_LIMIT = 50000;
function _activityStatusHtml(activity) {
  const labels = {
    pending: '等待', running: '进行中', completed: '完成', failed: '失败', cancelled: '取消', unknown:'结果未确认', declined:'已拒绝',
  };
  const status = labels[activity.status] ? activity.status : 'pending';
  return `<span class="turn-activity-status ${status}" data-activity-status="${status}">${labels[status]}</span>`;
}

function _renderToolRow(tc, index = 0) {
  const activity = tc && tc.title ? tc : normalizeToolActivity(tc || {}, index);
  const name = escapeHtml(activity.name || '?');
  const cmd = escapeHtml(activity.detail || _toolCmdFromInput(activity.input));
  const duration = activity.durationMs !== null && activity.durationMs !== undefined && Number.isFinite(Number(activity.durationMs))
    ? `<span class="turn-activity-duration">${escapeHtml(_fmtDuration(Number(activity.durationMs)))}</span>`
    : '';
  const exit = activity.exitCode !== null ? `<span class="turn-activity-exit">exit ${escapeHtml(activity.exitCode)}</span>` : '';
  // 2026-11-20 用户反馈：MCP 工具（助理开会话、派活、记备忘…）的标题和结果说人话，原始 JSON 收进「查看原始数据」。
  const human = _toolHuman(activity);
  const shownName = human ? escapeHtml(human.title) : name;
  const shownCmd = human ? escapeHtml(human.subject || '') : cmd;
  const statusHtml = human && human.statusText
    ? `<span class="turn-activity-status tc-human-status ${escapeHtml(human.tone || '')}" data-activity-status="${escapeHtml(activity.status || '')}">${escapeHtml(human.statusText)}</span>`
    : _activityStatusHtml(activity);
  const head = `<span class="turn-activity-kind kind-${escapeHtml(activity.kind || 'other')}" aria-hidden="true"></span><span class="tc-row-name"${human ? ` title="${name}"` : ''}>${shownName}</span>${shownCmd ? ` <span class="tc-row-cmd">${shownCmd}</span>` : ''}<span class="turn-activity-row-meta">${duration}${exit}${statusHtml}</span>`;
  const hasResult = typeof activity.result === 'string' && activity.result.length > 0;
  const activityAttrs = ` data-activity-id="${escapeHtml(activity.id || `activity-${index}`)}" data-activity-kind="${escapeHtml(activity.kind || 'other')}"`;
  if (!hasResult) return `<div class="tc-row turn-activity-item"${activityAttrs}>${head}</div>`;
  const isErr = activity.status === 'failed' || activity.isError === true;
  const rawLen = activity.result.length;
  const deferred = activity.resultTruncated;
  const truncated = deferred || rawLen > _TOOL_RESULT_HARD_LIMIT;
  const body = truncated
    ? activity.result.slice(0, _TOOL_RESULT_HARD_LIMIT)
    : activity.result;
  const sizeText = `${rawLen.toLocaleString('zh-CN')} 字符`;
  const errBadge = isErr && !(human && human.statusText) ? '<span class="tc-row-errbadge">✗ 错误</span>' : '';
  const humanLines = human && human.lines.length
    ? `<ul class="tc-human">${human.lines.map(line => `<li>${escapeHtml(line)}</li>`).join('')}</ul><details class="tc-raw"><summary>查看原始数据</summary>`
    : '';
  return `<details class="tc-row tc-row-with-result turn-activity-item${isErr ? ' tc-row-err' : ''}" data-tool-result-len="${rawLen}"${activityAttrs}>
    <summary class="tc-row-head">${head}${errBadge}<span class="tc-row-actions"><button class="tc-row-preview-btn" data-action="tc-toggle-preview" type="button" title="预览工具返回">👁 预览</button></span></summary>
    ${humanLines}<div class="tc-result-wrap">
      <div class="tc-result-toolbar">
        <span class="tc-result-meta">${deferred ? '预览 · 全文按需读取' : truncated ? `预览 ${_TOOL_RESULT_HARD_LIMIT.toLocaleString('zh-CN')} / ${sizeText} · 全文保留` : sizeText}</span>
        ${truncated ? '<button class="tc-result-full" data-action="tc-open-full-result" type="button">查看全文</button>' : ''}
        <button class="tc-result-copy" data-action="tc-copy-result" type="button" title="复制全文">📋 复制</button>
      </div>
      <pre class="tc-result${isErr ? ' tc-result-err' : ''}" data-result-raw>${escapeHtml(body)}</pre>
    </div>${humanLines ? '</details>' : ''}
  </details>`;
}

function _toolHuman(activity) {
  try { return require('../core/human-readable').toolHumanSummary(activity); } catch { return null; }
}

function renderToolCluster(turnId, toolCalls, total = toolCalls?.length || 0) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return '';
  const activities = toolCalls.map((tool, index) => normalizeToolActivity(tool, index));
  const counts = {};
  for (const activity of activities) counts[activity.status] = (counts[activity.status] || 0) + 1;
  const breakdown = [
    counts.running ? `${counts.running} 进行中` : '',
    counts.pending ? `${counts.pending} 等待` : '',
    counts.completed ? `${counts.completed} 完成` : '',
    counts.failed ? `${counts.failed} 失败` : '',
    counts.cancelled ? `${counts.cancelled} 取消` : '',
    counts.unknown ? `${counts.unknown} 结果未确认` : '',
    counts.declined ? `${counts.declined} 已拒绝` : '',
  ].filter(Boolean).join(' · ');
  const items = activities.map(_renderToolRow).join('');
  const activeOutput = [...activities].reverse().find(a => a.status === 'running' && a.name === 'commandExecution' && a.result);
  const outputTail = activeOutput ? String(activeOutput.result).slice(-600).trim().split(/\r?\n/).slice(-2).join('\n') : '';
  return `<details class="tc-cluster turn-activity-rail${activities.length === 1 ? ' tc-cluster-single' : ''}" data-turn="${escapeHtml(turnId)}" data-activity-count="${total}">
    <summary class="tc-cluster-head"><span class="turn-activity-title">活动 ${total}</span><span class="turn-activity-breakdown">${total > activities.length ? `最近 ${activities.length} 项：` : ''}${escapeHtml(breakdown)}</span></summary>
    <div class="tc-cluster-list">${items}${total > activities.length ? '<button type="button" data-action="tc-show-all">查看全部活动</button>' : ''}</div>
  </details>${outputTail ? `<div class="turn-active-output"><span>最近命令输出</span><pre>${escapeHtml(outputTail)}</pre></div>` : ''}`;
}

const renderDeliverySummary = delivery => require('./delivery-summary').renderDeliverySummary(delivery, escapeHtml);
const renderDeliveryGlance = delivery => require('./delivery-summary').renderDeliveryGlance(delivery, escapeHtml);

function _disclosureKey(element, index) {
  if (!element) return `details:${index}`;
  if (element.dataset && element.dataset.activityId) return `activity:${element.dataset.activityId}`;
  if (element.classList?.contains('conversation-long-message') || element.classList?.contains('conversation-quote-toggle')) return require('./message-disclosure-state').key(element);
  if (element.classList && element.classList.contains('turn-thinking')) return 'thinking';
  if (element.classList && element.classList.contains('chat-process')) return 'chat-process';
  if (element.classList && element.classList.contains('turn-delivery-summary')) return 'delivery';
  if (element.classList && element.classList.contains('tc-cluster')) return `cluster:${element.dataset.turn || ''}`;
  return `details:${index}:${element.className || ''}`;
}

function _captureCardUiState(card) {
  const disclosures = new Map();
  Array.from(card.querySelectorAll('details')).forEach((element, index) => {
    disclosures.set(_disclosureKey(element, index), !!element.open);
  });
  const selectionApi = typeof win.getSelection === 'function' ? win.getSelection() : null;
  let selection = null;
  try {
    if (selectionApi && selectionApi.rangeCount > 0) {
      const range = selectionApi.getRangeAt(0);
      const body = card.querySelector('.turn-body');
      if (body && body.contains(range.commonAncestorContainer)) {
        const beforeStart = doc.createRange();
        beforeStart.selectNodeContents(body);
        beforeStart.setEnd(range.startContainer, range.startOffset);
        const beforeEnd = doc.createRange();
        beforeEnd.selectNodeContents(body);
        beforeEnd.setEnd(range.endContainer, range.endOffset);
        selection = {
          start: beforeStart.toString().length,
          end: beforeEnd.toString().length,
          text: selectionApi.toString(),
        };
      }
    }
  } catch {}
  const parent = card.parentElement;
  return {
    disclosures,
    selection,
    parent,
    followSnapshot: parent?._cardFollowController?.capture(),
    parentScrollTop: parent ? parent.scrollTop : 0,
    parentBottomGap: parent ? Math.max(0, parent.scrollHeight - parent.scrollTop - parent.clientHeight) : 0,
  };
}

function _restoreCardSelection(card, snapshot) {
  if (!snapshot || !snapshot.selection || typeof doc.createTreeWalker !== 'function') return false;
  const body = card.querySelector('.turn-body');
  const selectionApi = typeof win.getSelection === 'function' ? win.getSelection() : null;
  if (!body || !selectionApi) return false;
  const wantedStart = snapshot.selection.start;
  const wantedEnd = snapshot.selection.end;
  let cursor = 0;
  let startNode = null;
  let endNode = null;
  let startOffset = 0;
  let endOffset = 0;
  try {
    const showText = win.NodeFilter ? win.NodeFilter.SHOW_TEXT : 4;
    const walker = doc.createTreeWalker(body, showText);
    let node;
    while ((node = walker.nextNode())) {
      const length = node.textContent.length;
      // At a text-node boundary, start in the next node. Ending in the time
      // column would include a visual grid newline in the restored selection.
      if (!startNode && wantedStart < cursor + length) {
        startNode = node;
        startOffset = Math.max(0, Math.min(length, wantedStart - cursor));
      }
      if (!endNode && wantedEnd <= cursor + length) {
        endNode = node;
        endOffset = Math.max(0, Math.min(length, wantedEnd - cursor));
        if (!startNode && wantedStart === wantedEnd) { startNode = endNode; startOffset = endOffset; }
        break;
      }
      cursor += length;
    }
    if (!startNode) return false;
    if (!endNode) { endNode = startNode; endOffset = startOffset; }
    const range = doc.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    selectionApi.removeAllRanges();
    selectionApi.addRange(range);
    return selectionApi.toString() === body.textContent.slice(wantedStart, wantedEnd);
  } catch {}
  return false;
}

function _restoreCardUiState(card, snapshot) {
  if (!snapshot) return;
  Array.from(card.querySelectorAll('details')).forEach((element, index) => {
    const key = _disclosureKey(element, index);
    if (snapshot.disclosures.has(key)) element.open = snapshot.disclosures.get(key);
  });
  const selectionRestored = _restoreCardSelection(card, snapshot);
  if (snapshot.selection) {
    const raf = typeof win.requestAnimationFrame === 'function'
      ? win.requestAnimationFrame.bind(win)
      : (callback) => setTimeout(callback, 0);
    const restoreIfStillOurs = () => {
      if (!card.isConnected) return;
      const current = typeof win.getSelection === 'function' ? win.getSelection().toString() : '';
      // Never clobber a new user selection made after the patch. Re-apply only
      // when a later renderer/layout pass cleared the selection we restored.
      if (!current || current === snapshot.selection.text) _restoreCardSelection(card, snapshot);
    };
    raf(() => {
      restoreIfStillOurs();
      raf(restoreIfStillOurs);
    });
  }
  const parent = snapshot.parent;
  if (parent && card.parentElement === parent) {
    if (parent._cardFollowController) parent._cardFollowController.restore(snapshot.followSnapshot);
    else if (snapshot.parentBottomGap < 50) parent.scrollTop = parent.scrollHeight;
    else parent.scrollTop = snapshot.parentScrollTop;
  }
  return selectionRestored;
}

function _postProcessTurnCard(card, sessionId, deferActivity = false) {
  if (!card) return;
  if (typeof postProcessCardCodeBlocks === 'function') postProcessCardCodeBlocks(card);
  if (typeof postProcessToolResults === 'function') postProcessToolResults(card);
  const bodyEl = card.querySelector('.turn-body');
  if (bodyEl && typeof wrapPathLinksInElement === 'function') wrapPathLinksInElement(bodyEl, { sessionId, skipCodeBlocks: true });
  try { cardMedia.processCard(card, { sessionId }); } catch (error) { console.warn('[card-media]', error && error.message); }
  postProcessCardMath(card);
  require('./turn-error-help').enhanceCard(card);
  if (typeof postProcessLongTextFold === 'function') postProcessLongTextFold(card);
  require('./message-disclosure-state').restore(card);
  // 用户展开过的进展（含 Claude 思考摘要）在每次挂卡/重画的同一帧补回，避免流式时先收起再展开（Issue #23）。
  require('./conversation-message-view').syncProgressClamp(card);
  if (!deferActivity) require('./conversation-message-view').syncResponseNeighbors(card);
}

// 段落级原地更新用（2026-12-04）：不依赖排版、也不依赖卡片已挂进页面的加工，先在离屏的新卡上做完，再和旧卡逐节点比。
function _preProcessTurnCard(card, sessionId) {
  if (typeof postProcessCardCodeBlocks === 'function') postProcessCardCodeBlocks(card);
  if (typeof postProcessToolResults === 'function') postProcessToolResults(card);
  const bodyEl = card.querySelector('.turn-body');
  // 共享盘路径要等后台查到才变链接：离屏新卡不在页面上登记不了，这里记个标记，挂进页面后给页面上的正文补登记（复审 P1）。
  if (bodyEl && typeof wrapPathLinksInElement === 'function') wrapPathLinksInElement(bodyEl, { sessionId, skipCodeBlocks: true, onNetworkPending: () => { card.__hubNetworkPending = true; } });
  postProcessCardMath(card);
  require('./turn-error-help').enhanceCard(card);
}
// 挂进页面之后才能做的：图片与流程图（异步加载，要落在页面上的元素上）、长文折叠要量高度、折叠状态与相邻回复分组。
// 路径链接只在离屏阶段、公式渲染之前加一次（挂进页面后再扫会扫进公式，复审 P1）；网络共享盘路径后台查到后，下一次刷新的新卡里自然带上链接。
function _postProcessMountedTurnCard(card, sessionId) {
  try { cardMedia.processCard(card, { sessionId }); } catch (error) { console.warn('[card-media]', error && error.message); }
  if (typeof postProcessLongTextFold === 'function') postProcessLongTextFold(card);
  require('./message-disclosure-state').restore(card);
  require('./conversation-message-view').syncProgressClamp(card);
}

function patchTurnCardInPlace(existing, newCard, sessionId) {
  if (!existing || !newCard || typeof existing.replaceChildren !== 'function') return null;
  require('./card-prefix-fork').forgetCardActions(existing);
  require('./conversation-header-activity').restoreActivitySources(existing.parentElement);
  const snapshot = _captureCardUiState(existing);
  // 悬停时量出的「超出两行」标记跟着这一条进展走；重画后鼠标没动也要保留「展开」按钮。
  const { progressRowId } = require('./conversation-message-view');
  const clampedRows = new Set(Array.from(existing.querySelectorAll('.conversation-progress-row.progress-clamped'), progressRowId));
  const workingIndicator = existing.querySelector('.streaming-indicator');
  const workingAnimations = workingIndicator?.getAnimations?.({subtree:true}).map(animation=>({
    element:animation.effect?.target,name:animation.animationName,time:animation.currentTime,
  })) || [];
  const priorSessionId = existing.dataset.sessionId || String(sessionId || '');
  const patchCount = Number(existing.dataset.patchCount || 0) + 1;
  // 段落级原地更新（2026-12-04 移植本地已验证做法）：流式时每次都把整轮回答重新渲染成一张新卡，原来整批换掉旧卡的子节点，
  // 卡越长每次重新排版越久。现在新卡先离屏加工，再逐节点对到旧卡上：没变的段落 DOM 不动、不重新排版；卡片根只改变了的属性
  // （类名一删一加会重算整张卡的样式）。退路开关：界面控制台 window.__hubCardMorph = false 回到整卡换新。
  const morph = win.__hubCardMorph !== false;
  if (morph) require('./card-morph').syncRootAttributes(existing, newCard, ['data-session-id', 'data-patch-count', 'data-render-mode']);
  else {
    for (const attribute of Array.from(existing.attributes || [])) {
      if (attribute.name !== 'data-session-id') existing.removeAttribute(attribute.name);
    }
    for (const attribute of Array.from(newCard.attributes || [])) {
      existing.setAttribute(attribute.name, attribute.value);
    }
  }
  existing.dataset.sessionId = priorSessionId;
  existing.dataset.patchCount = String(patchCount);
  existing.dataset.renderMode = 'in-place';
  let morphStats = null;
  let morphed = false;
  if (morph) {
    // 加工时用到卡片根上的会话、编号（代码块折叠记忆的 key 等），与整卡换新时看到的一致
    newCard.dataset.sessionId = priorSessionId;
    newCard.dataset.patchCount = String(patchCount);
    newCard.dataset.renderMode = 'in-place';
    // 离屏加工或对齐中途出错（2026-12-04 审查 P1）：用加工前的原样副本整卡换新，再走完整加工，不留改了一半的卡。
    // 代码块加工不能重复跑，所以副本取在加工之前；卡片上的按钮都走事件委托，副本不丢事件。
    // 兜底副本只存 HTML 字符串（不每次深克隆节点，复审 P2）。
    const pristineHtml = newCard.innerHTML;
    const loadBadge = existing.querySelector('.turn-model-load');
    try {
      _preProcessTurnCard(newCard, sessionId);
      // 旧卡里由别处挂进来、新卡里没有的节点（标题栏的「工作中」转圈、模型负载标）留在原处不参与对齐（复审 P1）。
      morphStats = require('./card-morph').morphCardChildren(existing, newCard,
        node => node.nodeType === 1 && (node.classList?.contains('streaming-indicator') || node.classList?.contains('turn-model-load') || node.classList?.contains('body-fold-toggle') || node.classList?.contains('stage-rollup')));
      morphed = true;
      if (newCard.__hubNetworkPending) {
        const body = existing.querySelector('.turn-body');
        if (body && typeof win.__hubRememberNetworkPendingWrap === 'function') win.__hubRememberNetworkPendingWrap(body, { sessionId, skipCodeBlocks: true });
      }
    } catch (error) {
      console.warn('[card-morph] 段落级更新出错，本次改为整卡换新：', error && error.message);
      existing.innerHTML = pristineHtml;
      // 模型负载标是别处挂上的，整卡换新时补回原位（复审 P2）。
      if (loadBadge) existing.querySelector('.turn-who')?.insertAdjacentElement('afterend', loadBadge);
    }
  } else {
    existing.replaceChildren(...Array.from(newCard.childNodes));
  }
  if (workingIndicator && (!morphed || workingIndicator.parentElement !== existing.querySelector('.turn-head') || workingIndicator.nextSibling)) {
    existing.querySelector('.turn-head')?.appendChild(workingIndicator);
    // A streaming patch must not restart the ring/breathing on every delta.
    for (const saved of workingAnimations) {
      const animation=saved.element?.getAnimations?.().find(a=>a.animationName===saved.name);
      if (animation && typeof saved.time==='number') animation.currentTime=saved.time;
    }
  }
  if (morphed) _postProcessMountedTurnCard(existing, sessionId);
  else _postProcessTurnCard(existing, sessionId, true);
  for (const row of existing.querySelectorAll('.conversation-progress-row')) {
    if (clampedRows.has(progressRowId(row))) row.classList.add('progress-clamped');
  }
  const selectionRestored = _restoreCardUiState(existing, snapshot);
  require('./message-disclosure-state').restore(existing);
  // 原位重绘会重置 class 和子节点：所有重绘路径（流式更新、rerenderTurn）都在这里补回相邻消息的分组标记。
  noticeGroups.schedule(existing.parentElement);
  require('./conversation-message-view').syncResponseNeighbors(existing);
  if (!win.__cardRenderMetrics) win.__cardRenderMetrics = { inPlacePatches: 0, rootReplacements: 0 };
  win.__cardRenderMetrics.inPlacePatches += 1;
  if (morphStats) {
    const m = win.__cardRenderMetrics.morph || (win.__cardRenderMetrics.morph = { patches: 0, kept: 0, patched: 0, text: 0, replaced: 0, added: 0, removed: 0 });
    m.patches += 1; for (const key of Object.keys(morphStats)) m[key] += morphStats[key];
  }
  win.__cardRenderMetrics.lastSelection = {
    captured: snapshot.selection,
    restored: selectionRestored,
    text: typeof win.getSelection === 'function' ? win.getSelection().toString() : '',
  };
  return existing;
}

function rerenderTurn(turnId) {
  const card = root.querySelector(`.turn-card[data-turn-id="${turnId}"]`);
  if (!card || !state._sessionTurns) return;
  const turn = prepareTurnForRender(card.dataset.sessionId || getActiveSessionId(), state._sessionTurns.get(turnId));
  if (!turn) return;
  const tmp = doc.createElement('div');
  tmp.innerHTML = renderTurnCard(turn, cardActionContext(card.parentElement, card.dataset.sessionId || getActiveSessionId()));
  const newCard = tmp.firstElementChild;
  if (newCard) {
    patchTurnCardInPlace(card, newCard, card.dataset.sessionId || getActiveSessionId());
    publishTurnPresentation(card.dataset.sessionId || getActiveSessionId(), turn);
    scheduleModelLoads();
    refreshCardActions();
  }
}

function aiLetterFallback(kind) {
  const k = (kind || '?').toUpperCase();
  return k.length >= 2 ? k.slice(0, 2) : k + '?';
}

// === Spec 3 · W7 头部 metadata pills ===
// 工具数已经进入活动轨；这里只保留 token / context / duration（user 卡片仅字数）。
// 只用这一轮原生记录报告的窗口；名字不代表账号或线路实际可用的上下文长度。
function _fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
  return String(n);
}
function _fmtDuration(ms) {
  const s = ms / 1000;
  if (s >= 60) return (s / 60).toFixed(1) + 'min';
  return s.toFixed(1) + 's';
}
function _renderMetaPills(turn, compact = false) {
  // Item timestamps inherit the logical turn end; repeating that elapsed time
  // on every progress item is both noisy and misleading.
  if (turn.phase === 'commentary') return '';
  const isUser = turn.role === 'user';
  if (isUser) {
    const n = (turn.assistantContext?.userText ?? turn.text ?? '').length;
    if (!n) return '';
    return compact ? `<span class="turn-meta chat-word-count" title="消息字数">${n} 字</span>`
      : `<span class="turn-meta-pills"><span class="pill">📝 ${n} 字</span></span>`;
  }
  const pills = [];
  // Activity count moved into the richer lifecycle rail. Keeping the legacy
  // tool pill would repeat the same number immediately below the rail.
  if (turn.usage && (turn.usage.input_tokens || turn.usage.output_tokens)) {
    pills.push(`<span class="pill pill-token">⇡${_fmtTokens(turn.usage.input_tokens||0)} ⇣${_fmtTokens(turn.usage.output_tokens||0)}</span>`);
  }
  const contextTokens = turn.usage && (Object.hasOwn(turn.usage, 'context_tokens')
    ? turn.usage.context_tokens : turn.usage.input_tokens);
  if (typeof contextTokens === 'number' && contextTokens >= 0) {
    const win = Number(turn.usage.context_window);
    if (Number.isFinite(win) && win > 0) {
      const pct = Math.min(100, Math.round(contextTokens / win * 100));
      pills.push(`<span class="pill pill-ctx" title="${win.toLocaleString()} tokens">📊 ${pct}% ctx</span>`);
    } else pills.push('<span class="pill pill-ctx">上下文未知</span>');
  }
  const durationMs = turn.durationMs ?? (turn.tsEnd > turn.ts ? turn.tsEnd - turn.ts : null);
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    pills.push(`<span class="pill pill-time">⏱ ${_fmtDuration(durationMs)}</span>`);
  }
  if (pills.length === 0) return '';
  return `<span class="turn-meta-pills">${pills.join('')}</span>`;
}

function renderTurnSpeed(turn) {
  const display = require('./turn-speed-display').speedDisplay(turn.turnSpeed);
  return display ? `<span class="turn-speed" title="${escapeHtml(display.title)}" aria-label="${escapeHtml(display.text)}"><span class="turn-speed-detail">${escapeHtml(display.mode ? display.mode + ' · ' : '')}${display.label} </span>≈${escapeHtml(display.rate)}${display.whole ? `<span class="turn-speed-detail"> · 整轮 ${escapeHtml(display.whole)}</span>` : ''}<span class="turn-speed-unit"> tok</span>/s</span>` : '';
}

// === Spec 1 v0.9.0 · turn 卡片渲染 ===
function renderCardActions(turn, context = {}) {
  const user = turn.role === 'user', activity = turn.phase === 'activity';
  const webHandoff = options.enableWebHandoff && !user && !activity
    ? '<button type="button" class="ta-btn ta-web-handoff" data-action="to-web-chat" title="拼装问答纯文字并做基础密钥/工号替换后复制（代码和姓名不会脱敏，粘贴前请自行检查）">去网页深聊 ↗</button>'
    : '';
  const copy = activity ? '' : '<button class="ta-btn" data-action="copy" title="复制" aria-label="复制这条消息">复制</button>'
    // 2026-11-28：复制旁的下拉给「复制为图片」，把整张卡片按界面样式复制成图片。
    + '<details class="card-actions-menu card-copy-menu"><summary class="card-actions-more card-copy-caret" title="更多复制方式" aria-label="更多复制方式">▾</summary>'
    + '<div class="card-actions-popover card-copy-popover"><button class="ta-btn" data-action="copy-image" title="把这张卡片按界面样式复制成图片">复制为图片</button>'
    // 2026-12-09：补「复制为 Markdown / HTML」（整张卡口径），与每段回复的「复制 ▾」同一份实现（renderer/reply-copy-menu.js）。
    + '<button class="ta-btn" data-action="copy-markdown" title="复制这张卡片的 Markdown 原文">复制为 Markdown</button>'
    + '<button class="ta-btn" data-action="copy-html" title="带格式复制，贴进聊天软件、邮件、Word 保留加粗、表格和列表">复制为 HTML</button>'
    // 2026-12-11：只导出这一条回答（选保存位置，默认会话工作目录）。
    + (user ? '' : '<button class="ta-btn ta-export-first" data-action="export-markdown" title="把这条回答存成 .md 文件">导出为 Markdown 文件</button>'
      + '<button class="ta-btn" data-action="export-html" title="把这条回答存成能直接用浏览器打开的网页文件">导出为 HTML 文件</button>')
    + '</div></details>'
    + '<button class="ta-btn ta-quote" data-action="quote" title="引用到输入框：发送时带上来源，让 AI 知道你说的是哪一段" aria-label="引用这条消息">引用</button>'
    + webHandoff;
  const multi = '<button class="ta-btn ta-multi" data-action="multi-select">多选</button>';
  let fork = '';
  if (context.mainCard && !options.root) {
    const session=getSessionContext(context.sessionId);
    if (require('./card-prefix-fork').dshBranchVisible(turn, session))
      fork='<button type="button" class="ta-btn" data-action="dsh-fork-answer">从此处分支</button>';
    const action = require('./card-prefix-fork').branchAction(turn, session);
    if (action) fork = `<button type="button" class="ta-btn" data-action="fork-before-turn"${action.disabled ? ' disabled' : ''} title="${escapeHtml(action.title)}">从此处分支</button>`;
  }
  const secondary = user
    ? '<button class="ta-btn" data-action="resend">重发这条消息</button><button class="ta-btn" data-action="edit-resend">编辑重发</button><button class="ta-btn" data-action="prompt-inspect">查看完整 Prompt</button>'
      : ''
      + (!activity && turn.phase !== 'commentary' ? '<button class="ta-btn" data-action="regen" title="先查看待重发正文">重新生成…</button>' : '');
  return copy + '<details class="card-actions-menu"><summary class="card-actions-more" aria-label="更多消息操作">更多</summary>'
    + '<div class="card-actions-popover">' + multi + secondary + fork + '</div></details>';
}

// 只对 channelPrimary==='structured' 的会话；其他会话的失败卡不变（仍在「更多」里有重新生成）。
function failedRetryAction(turn, context = {}) {
  if (turn.role === 'user' || turn.nativeOutcome !== 'failed' || ['activity', 'commentary'].includes(turn.phase)) return '';
  if (getSessionContext(context.sessionId)?.channelPrimary !== 'structured') return '';
  return '<div class="turn-stopped-action turn-failed-retry">这一轮没有完成 · <button type="button" class="ta-btn" data-action="retry-failed" title="把上一句原样再发一次">重发</button></div>';
}

function stoppedEditAction(turn) {
  return turn.role === 'user' && require('./card-edit-resend').isStoppedUserTurn(turn)
    ? '<div class="turn-stopped-action">已停止 · <button type="button" class="ta-btn" data-action="edit-resend">编辑重发</button></div>' : '';
}

function latestUserCard(sessionId) {
  return Array.from(root.querySelectorAll('.turn-card.user') || []).filter(card => card.dataset.sessionId === String(sessionId)).at(-1) || null;
}

function markUserStopped(sessionId, card) {
  if (!card) return;
  const realId = optimisticUserAliases.get(JSON.stringify([sessionId, card.dataset.clientSubmissionId || card.dataset.turnId]));
  if (realId) card = root.querySelector(`.turn-card[data-turn-id="${cssEscape(realId)}"]`) || card;
  const turn = state._sessionTurns?.get(card.dataset.turnId) || { id: card.dataset.turnId, role: 'user', clientSubmissionId: card.dataset.clientSubmissionId };
  turn.stopped = true; card.dataset.stopped = 'true';
  try { require('./card-edit-resend').rememberStoppedTurn(win.localStorage, sessionId, turn); }
  catch { console.warn('[stopped-card] state could not be saved'); }
  if (card.querySelector('.turn-stopped-action')) return;
  const content = card.querySelector('.turn-content');
  if (content) { const root = doc.createElement('div'); root.innerHTML = stoppedEditAction(turn); content.append(root.firstElementChild); }
}

function confirmCardResend({ text, sessionLabel }) {
  return new Promise(resolve => {
    const modal = detailControls.dialog('查看待重发正文');
    const target = doc.createElement('p'), input = doc.createElement('textarea'), note = doc.createElement('p');
    target.textContent = '目标会话：' + sessionLabel;
    input.value = text; input.readOnly = true; input.setAttribute('aria-label', '待重发正文');
    note.textContent = '这是当前入口实际将发送的正文。只重发正文，不包含历史附件；不会仅重做某一条进展。';
    note.className = 'card-detail-image-source';
    const submit = doc.createElement('button'); submit.type = 'button'; submit.textContent = '按此正文重发';
    submit.className = 'card-resend-confirm';
    submit.addEventListener('click', () => { resolve(true); modal.close(); }, { once: true });
    modal.addEventListener('close', () => resolve(false), { once: true });
    modal.append(target, input, note, submit); modal.showModal();
  });
}

function renderTurnCard(turn, context = {}) {
  try { return renderTurnCardContent(turn, context); }
  catch (error) {
    console.warn('[turn-card] render failed:', turn?.id, error);
    // Keep the original turn in the store. One malformed message must not
    // disappear or prevent the rest of the conversation from being displayed.
    return `<div class="turn-card ${turn?.role === 'user' ? 'user' : 'assistant'} turn-render-error" data-turn-id="${escapeHtml(String(turn?.id || ''))}"><div class="turn-body" role="status"><p>这条消息显示失败，原始记录仍保留。可切到后台终端查看，或重新打开会话重试。</p><details><summary>技术详情</summary><pre>${escapeHtml(String(error?.message || error))}</pre></details><pre>${escapeHtml(typeof turn?.text === 'string' ? turn.text : '')}</pre></div></div>`;
  }
}

function renderTurnCardContent(turn, context = {}) {
  if (turn.role === 'divider') return `<div class="turn-card command-divider" data-turn-id="${escapeHtml(turn.id)}" role="separator"><span>${escapeHtml(turn.text)}</span></div>`;
  // turn = { id, role: 'user'|'assistant', text, ts, model?, kind?, toolCalls? }
  const isUser = turn.role === 'user';
  const bridgeCard = null;
  if (bridgeCard) return bridgeCard;
  const isSimple = turn.simpleChat === true;
  const isProgress = !isUser && turn.phase === 'commentary';
  // inherited = 从父会话补进来的「分支前」对话（见 core/branch-transcript-inheritance.js）。
  const teamFold = isUser ? require('./team-notice-identity').teamNoticeSummary(turn.text) : null;
  const teamSender = isUser ? require('./team-notice-identity').teamNoticeSender(turn.text) : null;
  // 别的会话经 hub 发来的消息、hub 回报（2026-12-07）：和团队消息一样折成一行「来自 X：第一句」，写给 AI 的回复说明只留在二级折叠的原文里。
  const peerFold = isUser && !teamFold ? require('./queued-prompt-summary').peerCardFold(turn.text) : null;
  const noticeFold = teamFold || (peerFold ? { kind: peerFold.kind, summary: `来自 ${peerFold.from}：${peerFold.summary || '（空消息）'}` } : null);
  // 摘要行里发送方和首句是用户原话：包进 data-i18n-skip，英文模式只翻「来自」这一格（2026-12-07 复审）。
  const noticeLineHtml = peerFold
    ? `${escapeHtml('来自')} <span data-i18n-skip>${escapeHtml(peerFold.from)}</span>：${peerFold.summary ? `<span data-i18n-skip>${escapeHtml(peerFold.summary)}</span>` : escapeHtml('（空消息）')}`
    : escapeHtml(noticeFold?.summary || '');
  const noUpdate = !isUser && require('../core/team-silent-reply').isNoUpdateReply(turn.text);
  const cls = (isUser ? 'turn-card user' : 'turn-card assistant') + (turn.inherited ? ' inherited' : '') + (noticeFold ? ' team-notice' : '') + (noUpdate ? ' no-update' : '');
  const who = peerFold ? peerFold.from : teamSender ? teamSender.label : teamFold?.kind === 'kickoff' ? '负责人' : teamFold?.kind === 'system' ? 'Hub' : isUser ? '用户' : (turn.model || (turn.source==='antigravity-cli' ? 'Antigravity' : turn.source==='acp' ? require('../core/ai-kinds').getKindLabel(turn.kind) : turn.kind) || 'Claude');
  const ts = turn.ts ? formatAbsoluteTime(turn.ts) : '';
  // 回答旁的 Agent 标识（2026-11-19 J 席）：名字写的是模型，这里补「哪个程序在答」；名字里已经写了就不重复。
  const agentLabel = !isUser && !turn.assistantIdentity ? require('../core/ai-kinds').getAgentLabel(turn.agentKind || turn.kind) : '';
  const agentBadge = agentLabel && !String(who).toLowerCase().includes(agentLabel.toLowerCase())
    ? `<span class="turn-agent-badge" data-agent="${escapeHtml(String(turn.kind || '').replace(/-resume$/, ''))}" title="由 ${escapeHtml(agentLabel)} 回答">${escapeHtml(agentLabel)}</span>` : '';

  // 头像分支
  let avatarHtml;
  if (isUser) {
    const src = (teamSender && !teamSender.onlyHub) || teamFold?.kind === 'kickoff' || peerFold?.kind === 'peer' ? chatAvatarSrc('codeagent') : USER_AVATAR_SRC;
    avatarHtml = noticeFold
      ? `<span class="turn-avatar av-logo av-team-sender" title="${escapeHtml(who)}"><img src="${src}" alt="${escapeHtml(who)}"${src === USER_AVATAR_SRC ? '' : ' data-av-kind="codeagent"'}></span>`
      : `<span class="turn-avatar av-logo av-user"><img src="${USER_AVATAR_SRC}" alt="用户 · AI Hub"></span>`;
  } else {
    const logo = chatAvatarSrc(turn.kind, { assistant: turn.assistantIdentity, model: turn.model });
    avatarHtml = logo
      ? `<span class="turn-avatar av-logo ${turn.assistantIdentity ? 'av-assistant' : 'av-character'}"><img src="${logo}" alt="${turn.assistantIdentity ? '企鹅助理' : escapeHtml(turn.kind || 'AI')}"${turn.assistantIdentity ? '' : ` data-av-kind="${escapeHtml(turn.kind || '')}" data-av-model="${escapeHtml(turn.model || '')}"`}></span>`
      : `<span class="turn-avatar av-letter">${escapeHtml(aiLetterFallback(turn.kind))}</span>`;
  }

  // 负责人「无新进展」暗号（core/team-silent-reply.js）：卡片本来就不占位置（renderer/team-ui.css）；万一样式没加载，也只写一句「无新进展」，不露暗号原文。
  // 空回答卡的占位（用户反馈：流式期间误报「这条消息没有正文」，会被当成答完了或出错了）：
  // 会话此刻在跑、这张卡属于本次运行时，一律写「正在生成…」（Claude Code 的 jsonl 流式期间 stop_reason 是 null，
  // 上一版只认 inProgress / running，正好漏了它）；中断、失败照实写；停了且确实没有文字时写「这一轮没有输出文字」。
  const emptyText = !String(turn.text || '').trim();
  const bare = !turn.toolCalls?.length && !turn.attachments?.length && !turn.replySegments?.length
    && !hasThinkingContent(turn.thinking) && !turn.presentation?.activities?.length;
  const liveEmptyNow = emptyText && !noUpdate && !isUser && liveEmptyTurn(turn, context.sessionId);
  // 在跑：只有思考 / 什么都还没有 → 「正在生成…」；已经有工具或过程 → 不占位（过程行自己会显示）。
  const dshFailure = !isUser && turn.kind === 'deepseek-acp' && turn.dshFailure;
  const emptyNative = noUpdate ? '无新进展' : liveEmptyNow ? (bare && turn.nativeOutcome !== 'completed' ? '正在生成…' : '') : emptyText && (({completed:'本轮已完成，没有回答正文',interrupted:'本轮已中断',failed:dshFailure ? require('../core/i18n').translate(dshFailure) : '本轮执行失败'})[turn.nativeOutcome]
    || (bare && NO_TEXT));
  // 回答卡读不到正文（答完了却没正文 / 整条没内容）且是 CodeAgent 会话：留一个就地提示位，
  // 本机 CodeAgent 版本过旧时在这里写原因和「升级 CodeAgent」（renderer/codeagent-version-inline.js）。
  const answerMissing = !isUser && !noUpdate && (emptyNative === '本轮已完成，没有回答正文' || emptyNative === NO_TEXT)
    && isCodeAgentKind(getSessionContext(context.sessionId)?.kind || turn.kind);
  const versionSlot = answerMissing ? require('./codeagent-version-inline').slotHtml() : '';
  // An engine-initiated turn (channel input, scheduled task) that could not
  // continue an earlier card is marked in the head, not above the body: the
  // body reads like every other answer, matching Codex's card density.
  const nativeChip = turn.nativeActivity && !isProgress
    ? `<span class="turn-branch-chip turn-native-chip" title="Claude 自行发起的回合${turn.nativeOrigin?.kind ? '：' + escapeHtml(turn.nativeOrigin.kind) : ''}">后台</span>` : '';
  // 公司助理会话（prepareTurnForRender 打的标）：正文里的出处编号 [mail:…] [msg:…] 换成灰色「出处」标签，
  // 点开交给助理页显示本机原文；别的会话一个字符都不动。
  const sourceTags = html => turn.assistantSourceMarks ? require('./assistant-source-marks').tagSourceMarks(html, escapeHtml) : html;
  // 每段「复制 ▾」：Markdown 原文按「会话|回合」登记（流式覆盖同一条）；出处编号在卡片上是按钮、「复制」不带，Markdown 同样去掉。
  const copyOpts = { copySlot: context.sessionId && turn.id ? `${context.sessionId}|${turn.id}` : '',
    copyTransform: turn.assistantSourceMarks ? require('./reply-copy-menu').stripSourceMarks : null,
    briefFold: isUser || isProgress ? null : briefFoldState(turn, context.sessionId) };
  const failureLine = dshFailure && !emptyText && !noUpdate && !isProgress &&
    (turn.nativeOutcome==='failed' || turn.deliveryContext?.nativeOutcome==='failed') && !turn.text.includes(dshFailure)
    ? `<div class="turn-native-outcome" data-copy-exclude>${escapeHtml(require('../core/i18n').translate(dshFailure))}</div>` : '';
  const retryLine = turn.dshRetrying && !isUser && !isProgress && !emptyText
    ? `<div class="turn-native-outcome" data-copy-exclude>${escapeHtml(require('../core/i18n').translate('连接中断，正在重新生成'))}</div>` : '';
  const body = retryLine + failureLine + sourceTags(isProgress && !emptyNative ? require('./conversation-message-view').renderProgressRow(turn,
    {escapeHtml,renderMarkdown:renderMarkdownPreservingLocalPaths,foldLong:false,actions:renderCardActions(turn, context)})
    : emptyNative ? `<span class="turn-native-outcome">${escapeHtml(emptyNative)}</span>${versionSlot}`
    : (!isUser && require('./conversation-message-view').renderReplySegments(turn,
      {collapseLong:turn.source==='antigravity-cli',copyMenu:true,...copyOpts,escapeHtml,renderMarkdown:renderMarkdownPreservingLocalPaths}))
      || require('./conversation-message-view').renderMessageBody(turn.assistantContext?.userText ?? turn.text,
      {isUser,collapseLong:turn.source==='antigravity-cli',copyMenu:!isUser,...copyOpts,escapeHtml,renderMarkdown:renderMarkdownPreservingLocalPaths}));
  const peerBody = peerFold ? require('./conversation-message-view').renderMessageBody(peerFold.body,
      {isUser,collapseLong:false,escapeHtml,renderMarkdown:renderMarkdownPreservingLocalPaths})
      + `<details class="peer-notice-raw" data-copy-exclude><summary>原文</summary><pre data-i18n-skip>${escapeHtml(turn.text)}</pre></details>` : '';
  const foldedBody = noticeFold
    ? `<details class="team-notice-fold"><summary class="team-notice-line" title="点击展开完整消息">${noticeLineHtml}</summary><div class="team-notice-full">${peerFold ? peerBody : body}</div></details>`
    : body;
  const attachments = isUser ? renderImageAttachments(turn.attachments, { escapeHtml, cwd: turn.attachmentCwd }) : '';
  const assistantContext = isUser && turn.assistantContext
    ? `<details class="assistant-turn-context"><summary>本轮请求 · 查看原生提交内容</summary><pre>${escapeHtml(turn.assistantContext.rawText)}</pre></details>` : '';
  const presentation = turn.presentation || buildTurnPresentation(turn);
  // 活动轨保留原 tc-cluster class 兼容现有交互/样式，同时增加显式 lifecycle。
  const toolHtml = renderToolCluster(turn.id || '', _fullActivityTurns.has(turn.id) ? turn.toolCalls : presentation.activities, presentation.activityCount);
  const deliveryHtml = !isUser && turn.phase !== 'commentary' && turn.phase !== 'activity' ? renderDeliverySummary(presentation.delivery) : '';
  const glanceHtml = deliveryHtml && !isSimple ? renderDeliveryGlance(presentation.delivery) : '';
  const bodyHtml = `<div class="turn-body${isProgress && !emptyNative ? ' conversation-progress-row' : ''}${turn.text || emptyNative ? '' : ' turn-body-empty'}">${foldedBody}</div>
      ${attachments}
      ${assistantContext}
      ${isUser && turn.promptReceipt && !turn.receiptCompact ? `<div class="turn-prompt-receipt" role="status">${escapeHtml(turn.promptReceipt)}</div>` : ''}`;
  const receiptBadge = isUser && turn.promptReceipt && turn.receiptCompact ? require('../core/native-feedback').receiptBadge(turn.promptReceipt) : null;
  const receiptHtml = receiptBadge ? `<span class="turn-prompt-receipt is-compact" role="status" data-tone="${escapeHtml(receiptBadge.tone)}" title="${escapeHtml(receiptBadge.title)}" aria-label="${escapeHtml(receiptBadge.title)}">${escapeHtml(receiptBadge.mark)}</span>` : '';
  const primaryHtml = !isUser && !isProgress && turn.phase !== 'activity'
    ? `<div class="turn-primary${glanceHtml ? ' has-glance' : ''}"><div class="turn-primary-copy">${bodyHtml}</div>${glanceHtml}</div>`
    : bodyHtml;

  // === Spec 2 · S8: thinking 字段 (assistant only, default collapsed) ===
  // S1 parser exposes turn.thinking as multi-block joined string (or null).
  // Render as <details> ABOVE main body — chronologically thinking precedes the answer.
  // Only attached for assistant role with non-empty string; user turns never carry thinking.
  let thinkingHtml = '';
  if (!isUser && typeof turn.thinking === 'string' && turn.thinking.length > 0) {
    const thinkingBody = renderMarkdownPreservingLocalPaths(turn.thinking);
    // 2026-12-07：标题只写「思考过程」加灰字字数，不再把前 200 字符原文塞进标题。
    const summaryLabel = `思考过程<span class="turn-thinking-count">${escapeHtml(turn.thinking.length.toLocaleString('zh-CN'))} 字</span>`;
    thinkingHtml = `<details class="turn-thinking">
        <summary class="turn-thinking-summary">${summaryLabel}</summary>
        <div class="turn-thinking-body">${thinkingBody}</div>
      </details>`;
  }

  // 结构化会话的卡片实况：非结构化会话 turn.liveCard 不存在，下面几段都是空串，卡片逐字节不变。
  const live = isUser ? null : turn.liveCard || null;
  const liveView = live ? require('./turn-live-status') : null;
  const stripHtml = live ? liveView.renderLiveStrip(live, escapeHtml,
      (turn.toolCalls || []).length ? `<div class="tc-cluster-list" data-turn="${escapeHtml(turn.id || '')}">${turn.toolCalls.map(_renderToolRow).join('')}</div>` : '') : '';
  const permHtml = live ? liveView.renderPermBoxes(live, escapeHtml, { renderMarkdown: renderMarkdownPreservingLocalPaths }) : '';
  const filesHtml = live ? liveView.renderFileChips(live, escapeHtml) : '';
  const doneChip = live ? liveView.renderDoneChip(live, escapeHtml) : '';
  const progressMessages = turn.chatProcessMessages || [];
  const progressHtml = isSimple && progressMessages.length
    ? sourceTags(require('./conversation-message-view').renderMessageSequence(progressMessages,
      { escapeHtml, renderMarkdown: renderMarkdownPreservingLocalPaths, foldLong: false })) : '';
  const processCount = Number(presentation.activityCount || 0);
  // The activity preview shows only the latest items; warnings count the full reply.
  const failedActivities = (turn.toolCalls || []).map(normalizeToolActivity).filter(a => a.status === 'failed' || a.isError === true);
  // 授权提示没人点、CLI 等到超时报错的：单独说清「没人授权，已超时」，免得只看到「失败」当成故障。
  const permissionTimeouts = failedActivities.filter(a => isPermissionTimeout(a.result)).length;
  let sandboxKindOf = () => '';
  if (/^deepseek/.test(String(turn.kind || ''))) { try { const fn = require('../core/human-readable').sandboxBlockKind; if (typeof fn === 'function') sandboxKindOf = fn; } catch { /* 旧版没有就不分 */ } }
  const sandboxKinds = failedActivities.filter(a => !isPermissionTimeout(a.result)).map(a => sandboxKindOf(a.result));
  const sandboxBlocked = sandboxKinds.filter(k => k === 'denied').length;
  const sandboxRejected = sandboxKinds.filter(k => k === 'rejected').length;
  const processFailures = failedActivities.length - permissionTimeouts - sandboxBlocked - sandboxRejected;
  // 点开「工具 N 条 · M 项失败」先看到哪一步失败、为什么（renderer/tool-failure-reason.js）；原始报错仍在下面的工具明细里。
  const failureListHtml = isSimple && failedActivities.length
    ? require('./tool-failure-reason').renderFailureList(failedActivities.map(a => {
      const sk = isPermissionTimeout(a.result) ? 'timeout' : sandboxKindOf(a.result);
      return { activity: a, hint: sk === 'timeout' ? '等你授权时没人点，已超时' : sk === 'denied' ? '被沙箱拦下（当前是编辑前确认档）' : sk === 'rejected' ? '你没有放行这一步' : '' };
    }), escapeHtml)
    : '';
  const processHtml = isSimple && (toolHtml || (!isUser && _renderMetaPills(turn)))
    ? `<details class="chat-process" data-copy-exclude><summary title="展开本轮工具结果与用量">工具${processCount ? ` ${processCount} 条` : ''}${processFailures ? `<span class="chat-process-warning"> · ${processFailures} 项失败</span>` : ''}${permissionTimeouts ? `<span class="chat-process-warning"> · ${permissionTimeouts} 项没人授权，已超时</span>` : ''}${sandboxBlocked ? `<span class="chat-process-warning"> · ${sandboxBlocked} 项被沙箱拦下</span>` : ''}${sandboxRejected ? `<span class="chat-process-warning"> · ${sandboxRejected} 项没放行</span>` : ''}</summary><div class="chat-process-body">${failureListHtml}${toolHtml}${_renderMetaPills(turn)}</div></details>` : '';
  // 结束后的统计行（renderer/turn-live-status.js renderFootMeta）：卡片头画了「工具 N 条」明细时，底部给可点的「▸ 工具 N 条」，点了展开那份明细。
  const footHtml = live ? liveView.renderFootMeta(live, escapeHtml, { toolCount: processHtml && toolHtml ? processCount : 0, failures: processFailures, time: ts }) : '';

  return `<div class="${cls}"${isSimple ? ' data-chat-style="message"' : ''}${isUser && turn.promptReceipt ? ` data-submission-id="${escapeHtml(turn.clientSubmissionId)}" data-receipt-authoritative="${turn.receiptAuthoritative === true}" data-delivery-status="${escapeHtml(turn.deliveryStatus || '')}"` : ''} data-turn-id="${escapeHtml(turn.id || '')}" data-response-id="${escapeHtml(turn.logicalTurnId || '')}" data-response-agent="${escapeHtml(turn.kind || '')}" data-phase="${escapeHtml(turn.phase || 'message')}"${noticeFold ? ` data-notice-kind="${escapeHtml(noticeFold.kind)}" data-notice-from="${escapeHtml(who)}" data-notice-line="${escapeHtml(noticeFold.summary)}"` : ''} data-presentation-source="${escapeHtml(presentation.source || 'deterministic')}"${turn.inherited ? ' data-inherited="1"' : ''}>
    ${avatarHtml}
    <div class="turn-content">
      <div class="turn-head">
        <span class="turn-who">${escapeHtml(peerFold ? (peerFold.kind === 'hub' ? 'Hub 回报' : '会话消息') : who)}</span>${agentBadge}
        ${!isUser && turn.phase ? `<span class="conversation-phase">${turn.phase === 'final_answer' ? '结果' : turn.phase === 'commentary' ? '进展' : turn.phase === 'activity' ? '活动记录' : '消息'}</span>` : ''}
        ${!isUser && !isSimple ? require('./conversation-header-activity').renderHeaderActivity('', '', true) : ''}
        ${turn.inherited ? '<span class="turn-branch-chip" title="分支前的对话，继承自父会话">分支前</span>' : ''}${nativeChip}${isUser && turn.steer ? '<span class="turn-branch-chip turn-steer-chip" title="这条消息是在执行中插话，DSH 在当前步骤结束后收到">插话</span>' : ''}${isUser && turn.phoneOrigin ? '<span class="turn-branch-chip turn-phone-chip" title="这句话是从手机 App 发给会话的">手机</span>' : ''}
        <span class="turn-meta">${escapeHtml(ts)}</span>${doneChip}${receiptHtml}
        ${isUser ? `<button class="ta-btn turn-compose-btn" data-action="prompt-composition" title="查看这条消息发出去的组成：系统提示、规则、记忆和你输入的正文">发送内容${turn.hubAttached?.length ? `<span class="turn-compose-count"> +${turn.hubAttached.length}</span>` : ''}</button>` : ''}
        ${!isUser && !(footHtml && live?.speed) ? renderTurnSpeed(turn) : ''}
        ${isSimple && isUser ? _renderMetaPills(turn, true) : ''}
        ${processHtml}
        <div class="turn-actions">
          ${isProgress && !isSimple ? '<button class="conversation-response-copy" data-action="conversation-response-copy" title="复制本轮当前已收到的完整回复">复制本轮</button>' : renderCardActions(turn, context)}
        </div>
      </div>
      ${isSimple ? `${stripHtml}${progressHtml ? `<div class="chat-progress-timeline" aria-label="本轮进展">${progressHtml}</div>` : ''}${permHtml}${filesHtml}<div class="chat-message-bubble${live?.streaming ? ' is-streaming' : ''}">${primaryHtml}${deliveryHtml}</div>${footHtml}` : `${thinkingHtml}${primaryHtml}${deliveryHtml}${toolHtml}${_renderMetaPills(turn)}`}${isUser && turn.hubNotice ? `<div class="turn-user-notice" data-copy-exclude>${escapeHtml(turn.hubNotice)}</div>` : ''}${stoppedEditAction(turn)}${failedRetryAction(turn, context)}
    </div>
  </div>`;
  // 2026-06-28 maintainer · 深空灰气泡皮肤：气泡背景挂在 .turn-body 上，故把工具簇与 meta-pills
  //   移到 .turn-body 之后（气泡下方）——气泡只含对话正文，工具/徽章作为附属信息独立成行，
  //   同时让长文本折叠只作用于正文（不再连带折叠工具簇）。所有渲染路径都走整卡重渲染，无冲突。
}
if (!options.root) win._renderTurnCard = renderTurnCard;

// === Spec 1 v0.9.0 · 代码块强化 (D2) ===
let _codeFoldThreshold = 30;
// 档位策略里的长代码块折叠行数（renderer.js 的 window.__hubLowOverhead 共享状态；高配档 / 模式关为 0）。
function _tierCodeFoldLines() {
  try { return Number(globalThis.window?.__hubLowOverhead?.tierPolicy?.()?.codeFoldLines) || 0; } catch { return 0; }
}
const _foldedCodesState = new Map();
const _bodyFoldState = new Map(); // turnId -> true(expanded) / false(folded)
const _turnRenderSigs = new Map(); // turnId -> compact content signature
const reconciledUserIds = new Set();
const optimisticUserAliases = new Map();

function reconcileOptimisticUserCards(sessionId, turns, { container = overlay(), kind } = {}) {
  if (!container) return;
  const sid = String(sessionId || '');
  const codeagent = isCodeAgentKind(kind || getSessionContext(sessionId)?.kind);
  const { userTextIdentity: normalize, isSentWithDroppedSymbols } = require('../core/conversation-display');
  for (const turn of turns) {
    if (turn?.role !== 'user' || !turn.id) continue;
    const key = JSON.stringify([sid, turn.id]);
    if (reconciledUserIds.has(key)) continue;
    reconciledUserIds.add(key);
    if (reconciledUserIds.size > 2000) reconciledUserIds.delete(reconciledUserIds.values().next().value);
    const raw = String(turn.text || '').trim();
    if (!raw) continue;
    const text = normalize(raw);
    const eligible = Array.from(container.querySelectorAll('.turn-card.user[data-optimistic="true"]')).filter(card => {
      if (card.dataset.sessionId !== sid) return false;
      const receipt = card.dataset.clientSubmissionId;
      if (turn.clientSubmissionId || receipt) {
        if (turn.clientSubmissionId && receipt) return turn.clientSubmissionId === receipt;
        if (!codeagent) return false;
      }
      const sentAt = Number(card.dataset.submittedAt);
      // 插话卡片的 ts 被提前到这一轮开始（排在回答之前），真实发出时刻在 sentAt。
      return !sentAt || Number(turn.sentAt ?? turn.ts) >= sentAt - 1000;
    });
    // 先认逐字一致的；对不上再认「原文只少了几个符号」的：系统终端吞掉的引号、破折号（core/pty-host.js）
    // 不该让同一句话显示两遍。
    const exact = eligible.filter(card => normalize(card.dataset.optimisticText) === text);
    const candidates = exact.length ? exact : eligible.filter(card => isSentWithDroppedSymbols(card.dataset.optimisticText || '', raw));
    // 一次发送的同回执副本一起移除；没有回执时仍只认领一张，不能按相同文字合并两次发送。
    const first = candidates[0], receipt = first?.dataset.clientSubmissionId;
    if (first) {
      require('./message-disclosure-state').carry(first, turn.id);
      optimisticUserAliases.set(JSON.stringify([sessionId, receipt || first.dataset.turnId]), turn.id);
      if (optimisticUserAliases.size > 2000) optimisticUserAliases.delete(optimisticUserAliases.keys().next().value);
    }
    if (first?.dataset.stopped === 'true') {
      turn.stopped = true;
      try { require('./card-edit-resend').rememberStoppedTurn(win.localStorage, sessionId, turn); }
      catch { console.warn('[stopped-card] state could not be saved'); }
    }
    for (const card of candidates) if (card === first || receipt && card.dataset.clientSubmissionId === receipt) { card.dataset.claimedBy = turn.id; card.remove(); }
  }
}

function reconcileCommandUserCards(sessionId, submissionIds, turns, { container = overlay(), kind, deferDividers = false } = {}) {
  if (!container || !isCodeAgentKind(kind || getSessionContext(sessionId)?.kind)) return;
  const ids = new Set(submissionIds || []), sid = String(sessionId || '');
  const dividers = new Map((turns || []).filter(turn => turn.role === 'divider' && turn.clientSubmissionId)
    .map(turn => [turn.clientSubmissionId, turn]));
  for (const card of container.querySelectorAll('.turn-card.user[data-optimistic="true"]')) {
    if (card.dataset.sessionId !== sid || !ids.has(card.dataset.clientSubmissionId)) continue;
    const turn = dividers.get(card.dataset.clientSubmissionId);
    if (turn && deferDividers) continue;
    const divider = turn && container.querySelector(`.turn-card[data-turn-id="${cssEscape(turn.id)}"]`);
    // Keep the compact separator in the placeholder's slot, within one paint.
    if (divider) container.insertBefore(divider, card);
    card.remove();
  }
}

// 公式组件加载完：把页面上还没渲染公式的卡补一遍（流式中途第一次出现公式时，在屏的卡就是靠这里渲染的）。
// 只在公式组件还没加载好时挂，只触发一次；渲染器销毁时摘掉。
const MATH_READY_EVENT = require('./lazy-scripts.js').MATH_READY_EVENT;
let onMathReady = null;
if (win && typeof win.addEventListener === 'function' && require('./lazy-scripts.js').mathPending(renderMathInElement)) {
  onMathReady = () => {
    onMathReady = null;
    if (disposed) return;
    try { for (const body of doc.querySelectorAll('.turn-body:not([data-math-rendered="true"])')) { const card = body.closest('.turn-card') || body.parentElement; if (card) postProcessCardMath(card); } }
    catch (error) { console.warn('[card-math] 补渲染失败：', error && error.message); }
  };
  win.addEventListener(MATH_READY_EVENT, onMathReady, { once: true });
}

function postProcessCardMath(cardEl) {
  if (!cardEl || !renderMathInElement) return false;
  // 用户自己发的话不是公式来源，不做公式渲染（否则 $5 ... $10 会被吃掉）。
  if (cardEl.classList?.contains('user')) return false;
  const body = cardEl.querySelector('.turn-body');
  if (!body || body.dataset.mathRendered === 'true') return false;
  // 公式组件按需加载（包5#3）：还没加载好时只开始加载，不记「已渲染」——流式更新时这里处理的常是离屏新卡，
  // 会被丢掉；加载完后由下面 'hub-lazy-math-ready' 的监听对页面上的卡补渲染。
  if (require('./lazy-scripts.js').mathPending(renderMathInElement)) {
    if (renderMathInElement.hasMath(body.textContent)) renderMathInElement.request();
    return false;
  }
  try {
    // 单个 $ 只认 $x$ 这类行内公式：先改写成 \(x\)，不再把任意成对的 $ 当公式。
    require('./card-math-dollars').convertInlineDollarsIn(body);
    renderMathInElement(body, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false },
      ],
      ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code', 'option'],
      ignoredClasses: ['katex', 'katex-display'],
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
    body.dataset.mathRendered = 'true';
    return true;
  } catch (error) {
    console.warn('[card-math] KaTeX render failed:', error && error.message);
    return false;
  }
}

function postProcessCardCodeBlocks(cardEl) {
  if (!cardEl) return;
  const blocks = cardEl.querySelectorAll('pre > code');
  blocks.forEach((code, idx) => {
    const pre = code.parentElement;
    // marked adds class="language-xx"; pull first language match
    const lang = (code.className.match(/language-(\w+)/) || [, ''])[1];
    const lines = code.textContent.split('\n').length;
    const turnId = cardEl.dataset.turnId || '';
    const codeKey = `${cardEl.dataset.sessionId || ''}:${turnId}:code:${idx}`;
    // 按电脑配置分档（2026-12-03）：轻载 / 标准档长代码块默认折叠，展开时才做高亮；高配档 tierFold 为 0，与原来相同。
    const tierFold = _tierCodeFoldLines();
    const foldByTier = tierFold > 0 && lines > tierFold;
    const expanded = _foldedCodesState.has(codeKey) ? _foldedCodesState.get(codeKey) : !foldByTier;
    // prism highlight (only if language plugin loaded)
    if (lang && win.Prism && win.Prism.languages[lang] && (expanded || !foldByTier)) {
      try { code.innerHTML = win.Prism.highlight(code.textContent, win.Prism.languages[lang], lang); }
      catch {}
    } else if (lang && foldByTier) code.dataset.pendingHighlight = lang;
    // wrap pre in .code-block-wrap, add Copy button + fold toggle if long
    const wrap = doc.createElement('div');
    wrap.className = 'code-block-wrap';
    wrap.dataset.codeKey = codeKey;
    wrap.dataset.lang = lang || 'text';
    wrap.dataset.lines = lines;
    pre.parentNode.insertBefore(wrap, pre);
    wrap.appendChild(pre);
    // Copy button
    const copyBtn = doc.createElement('button');
    copyBtn.className = 'code-copy';
    copyBtn.textContent = '📋 Copy';
    copyBtn.dataset.action = 'code-copy';
    wrap.appendChild(copyBtn);
    // Fold toggle (long blocks)
    if ((lines > _codeFoldThreshold || foldByTier) && !expanded) {
      pre.style.display = 'none';
      const toggle = doc.createElement('div');
      toggle.className = 'code-toggle';
      toggle.dataset.action = 'code-expand';
      toggle.textContent = `▸ 展开 ${_codeFoldThreshold} of ${lines} 行 · ${lang || 'text'}`;
      wrap.appendChild(toggle);
    } else if (lines > _codeFoldThreshold) {
      const toggle = doc.createElement('div');
      toggle.className = 'code-toggle';
      toggle.dataset.action = 'code-collapse';
      toggle.textContent = `▾ 折叠 (${lines} 行)`;
      wrap.appendChild(toggle);
    }
  });
}

// === Spec 3 · 长 markdown 文本默认展开，保留用户主动折叠 ===
// Mount 后按正文高度提供折叠按钮；只在用户选择后添加 folded。
const _BODY_FOLD_THRESHOLD_PX = 400;
function postProcessLongTextFold(cardEl) {
  if (!cardEl) return;
  const body = cardEl.querySelector('.turn-body');
  if (!body) return;
  // 段落级更新会保留上一拍的折叠按钮与类名（2026-12-04 复审 r5）：流式跨过长文门槛改成自带「收起全文」的长文块、
  // 或正文变短不再需要折叠时，先清掉旧的一套，免得两套折叠条同时出现、或停在折叠态被截断。
  const clearBodyFold = () => {
    cardEl.querySelectorAll('.body-fold-toggle').forEach(n => n.remove());
    body.classList.remove('body-foldable', 'folded');
  };
  if (cardEl.dataset.phase==='commentary') { clearBodyFold(); return; }
  if (body.querySelector('.conversation-long-message')) { clearBodyFold(); return; }
  // 已存在折叠按钮（rerender 路径） → 跳过
  if (cardEl.querySelector('.body-fold-toggle')) {
    if (body.scrollHeight <= _BODY_FOLD_THRESHOLD_PX) clearBodyFold();
    return;
  }
  if (body.scrollHeight <= _BODY_FOLD_THRESHOLD_PX) return;
  const turnId = `${cardEl.dataset.sessionId || ''}:${cardEl.dataset.turnId || ''}`;
  const expanded = _bodyFoldState.get(turnId) !== false;
  body.classList.add('body-foldable');
  if (!expanded) body.classList.add('folded');
  const btn = doc.createElement('div');
  btn.className = 'body-fold-toggle';
  btn.dataset.action = expanded ? 'body-collapse' : 'body-expand';
  btn.textContent = expanded ? '▴ 折叠' : '▾ 展开全文';
  body.parentElement.insertBefore(btn, body.nextSibling);
}

// 全局 click handler: 长文本展开/折叠
listen('click', (e) => {
  if (!options.root && e.target.closest('[data-split-secondary]')) return;
  // 助理回答里的「出处」标签：助理页负责读本机原文（renderer/company-assistant-page.js）。
  const sourceTag = e.target.closest && e.target.closest('[data-action="assistant-source"]');
  if (sourceTag) {
    e.preventDefault(); e.stopPropagation();
    const show = win.__companyAssistantShowSource;
    if (typeof show !== 'function') return;
    Promise.resolve(show(sourceTag.dataset.source || '')).catch(error => console.warn('[assistant-source]', error));
    return;
  }
  const bridgeAction = e.target.closest('[data-bridge-action]');
  if (bridgeAction) {
    e.preventDefault(); e.stopPropagation();
    void bridgeThreads.act(bridgeAction);
    return;
  }
  // 精要折叠：「以后都展开」/「恢复折叠」就地切换，页面上的长回答一起跟着变（按钮在 summary 里，不触发这一条的展开收起）。
  const always = e.target.closest && e.target.closest('[data-action="brief-fold-always-open"], [data-action="brief-fold-restore"]');
  if (always) {
    e.preventDefault(); e.stopPropagation();
    setBriefFoldAlwaysOpen(always.dataset.action === 'brief-fold-always-open');
    return;
  }
  const btn = e.target.closest && e.target.closest('[data-action="body-expand"], [data-action="body-collapse"]');
  if (!btn) return;
  const card = btn.closest('.turn-card');
  if (!card) return;
  const body = card.querySelector('.turn-body');
  if (!body) return;
  const turnId = `${card.dataset.sessionId || ''}:${card.dataset.turnId || ''}`;
  if (btn.dataset.action === 'body-expand') {
    if (turnId) _bodyFoldState.set(turnId, true);
    body.classList.remove('folded');
    btn.dataset.action = 'body-collapse';
    btn.textContent = '▴ 折叠';
  } else {
    if (turnId) _bodyFoldState.set(turnId, false);
    body.classList.add('folded');
    btn.dataset.action = 'body-expand';
    btn.textContent = '▾ 展开全文';
  }
});

function setBriefFoldAlwaysOpen(open) {
  try { if (open) win.localStorage?.setItem(BRIEF_ALWAYS_OPEN_KEY, '1'); else win.localStorage?.removeItem(BRIEF_ALWAYS_OPEN_KEY); } catch {}
  const tr = text => { try { return require('../core/i18n').translate(text); } catch { return text; } };
  // 换了总开关就从头算：以前单条展开、收起的记录作废，之后再单独点的照常记住。
  require('./message-disclosure-state').forgetBriefDetails();
  for (const details of root.querySelectorAll('details.brief-detail')) {
    details.open = open;
    if (open) details.dataset.alwaysOpen = '1'; else delete details.dataset.alwaysOpen;
    const button = details.querySelector(':scope > summary .brief-always');
    if (!button) continue;
    button.dataset.action = open ? 'brief-fold-restore' : 'brief-fold-always-open';
    button.textContent = tr(open ? '恢复折叠' : '以后都展开');
    button.title = tr(open ? '长回答重新先给精要、详情折起' : '以后长回答都整段展开，不再折起详情');
  }
}

// 「以后都展开」放在 summary 里，键盘回车、空格要触发它自己，不能变成展开收起。
listen('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const always = e.target.closest?.('.brief-always');
  if (!always) return;
  e.preventDefault(); e.stopPropagation();
  setBriefFoldAlwaysOpen(always.dataset.action === 'brief-fold-always-open');
});

// === Spec 4 · 工具返回预览 (postProcessToolResults) ===
// _renderToolRow 已把有界预览放进 <pre data-result-raw>。这里做三件事：
//   1) JSON 自动检测：trim 后首字符是 { 或 [ 且 JSON.parse 成功 → 重排 + Prism 高亮
//   2) >2KB 加 is-folded class（CSS 控制 max-height + 渐变），toolbar 注入"展开全部"按钮
//   3) 已处理过的 <pre> 用 data-tc-processed=1 防重入（rerender 路径会重跑）
const _TOOL_RESULT_FOLD_THRESHOLD = 2048;
function postProcessToolResults(cardEl) {
  if (!cardEl) return;
  const pres = cardEl.querySelectorAll('pre.tc-result[data-result-raw]');
  pres.forEach((pre) => {
    if (pre.dataset.tcProcessed === '1') return;
    pre.dataset.tcProcessed = '1';
    const raw = pre.textContent;
    // JSON 检测：避免对纯文本/HTML/log 做无意义解析
    const lead = raw.trimStart()[0];
    if ((lead === '{' || lead === '[') && raw.length < _TOOL_RESULT_HARD_LIMIT) {
      try {
        const parsed = JSON.parse(raw.trim());
        const formatted = JSON.stringify(parsed, null, 2);
        if (win.Prism && win.Prism.languages && win.Prism.languages.json) {
          pre.innerHTML = win.Prism.highlight(formatted, win.Prism.languages.json, 'json');
        } else {
          pre.textContent = formatted;
        }
        pre.classList.add('is-json');
      } catch {
        // 不是合法 JSON（如 mcp 错误回包是 JSON 头但坏掉）→ 保留原文
      }
    }
    // 长内容折叠 — 走 dataset 里 <details> 的真实长度，比 textContent.length 准
    // （Prism 高亮后 innerHTML 多了 span tag，但 textContent 仍是纯文本所以也对，留 dataset 兜底）
    const details = pre.closest('.tc-row-with-result');
    const lenBytes = details ? parseInt(details.dataset.toolResultLen || '0', 10) : raw.length;
    if (lenBytes > _TOOL_RESULT_FOLD_THRESHOLD) {
      pre.classList.add('tc-result-foldable', 'is-folded');
      const toolbar = pre.parentElement && pre.parentElement.querySelector('.tc-result-toolbar');
      if (toolbar && !toolbar.querySelector('.tc-result-expand')) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'tc-result-expand';
        btn.dataset.action = 'tc-toggle-fold';
        btn.textContent = lenBytes > _TOOL_RESULT_HARD_LIMIT ? '展开预览' : '展开输出';
        btn.title = '展开/折叠当前预览';
        toolbar.appendChild(btn);
      }
    }
  });
}

// 全局 click handler: 👁 预览 toggle + 复制全文 + 展开/折叠超长
listen('click', (e) => {
  if (!options.root && e.target.closest('[data-split-secondary]')) return;
  const t = e.target;
  if (!t || !t.closest) return;

  // [1] 👁 预览按钮：toggle 父 <details>（按钮自身阻止冒泡防止"双重 toggle"）
  const previewBtn = t.closest('[data-action="tc-toggle-preview"]');
  if (previewBtn) {
    e.preventDefault();
    e.stopPropagation();
    const details = previewBtn.closest('details.tc-row-with-result');
    if (details) {
      details.open = !details.open;
      previewBtn.textContent = details.open ? '👁 收起' : '👁 预览';
    }
    return;
  }

  // Complete results are copied by card-detail-controls from their source.
  const allButton = t.closest('[data-action="tc-show-all"]');
  if (allButton) {
    e.preventDefault();
    const turnId = allButton.closest('[data-turn]')?.dataset.turn || allButton.closest('.turn-card')?.dataset.turnId;
    if (turnId) {
      _fullActivityTurns.add(turnId);
      rerenderTurn(turnId);
    }
    return;
  }

  // [3] ⏷ 展开/折叠超长 result
  const foldBtn = t.closest('[data-action="tc-toggle-fold"]');
  if (foldBtn) {
    e.preventDefault();
    e.stopPropagation();
    const wrap = foldBtn.closest('.tc-result-wrap');
    const pre = wrap && wrap.querySelector('pre.tc-result');
    const details = foldBtn.closest('.tc-row-with-result');
    if (pre && details) {
      const folded = pre.classList.toggle('is-folded');
      const lenBytes = parseInt(details.dataset.toolResultLen || '0', 10);
      foldBtn.textContent = folded ? (lenBytes > _TOOL_RESULT_HARD_LIMIT ? '展开预览' : '展开输出') : '折叠预览';
    }
    return;
  }
});

function mountTurnCard(container, turn) {
  turn = prepareTurnForRender(getActiveSessionId(), turn);
  const tmp = doc.createElement('div');
  tmp.innerHTML = renderTurnCard(turn, cardActionContext(container, getActiveSessionId()));
  const cardEl = tmp.firstElementChild;
  container.insertBefore(cardEl, container.querySelector(':scope > .streaming-indicator'));
  if (turn.id) state._sessionTurns.set(turn.id, turn);
  refreshCardActions();
  _postProcessTurnCard(cardEl, getActiveSessionId());
  noticeGroups.schedule(container);
  publishTurnPresentation(getActiveSessionId(), turn);
  scheduleModelLoads();
  return cardEl;
}
if (!options.root) win._mountTurnCard = mountTurnCard;

// === Spec 2 · S4: mountSessionTurnCard ===
// Mount a single Turn (from S1 parseClaudeTranscriptToTurns) as a card into #msg-overlay.
//
// Used by:
//   - S5 loadSessionHistoryToOverlay      — batch mount on session switch
//   - S6 turn-complete-event listener     — append on new assistant turn
//
// Boundary adapters / contract notes:
//   * renderTurnCard (line ~1630) accepts { id, role, text, ts, model?, kind?,
//     slotPokemon?, toolCalls? } and ignores unknown fields. S1 turns may
//     additionally carry { thinking, stopReason, usage } — those are passed
//     through harmlessly until S8 adds thinking rendering inside renderTurnCard.
//   * state._sessionTurns: spec1 stores raw `turn` objects (not wrapped),
//     because rerenderTurn (line ~1593) and getTurnFromCard (line ~1758) both
//     do `_sessionTurns.get(turnId)` and use the result as a turn directly.
//     Wrapping it in `{ sessionId, turn, element }` here would break those
//     button handlers. Instead we keep the Map shape (turnId → turn), and
//     stash sessionId on the DOM via cardEl.dataset.sessionId so future
//     per-session cleanup can find cards by sessionId without changing the
//     Map contract. The `element` is recoverable via
//     `doc.querySelector('.turn-card[data-turn-id="…"]')` (used by
//     rerenderTurn already).
// 2026-05-06 maintainer 重做 b54a3b6（原 fix 在 fix/card-overlay-scroll-lock 分支没合上 master）+
// Codex 多方审查补漏：chat UI 标准 scroll-respect-user 模式 — 仅当用户在底部 50px
// 容差内才自动跟随,否则尊重用户向上翻历史的意图。此 helper 守护三处:
//   (1) mountSessionTurnCard 的 opts.autoScroll(turn-complete-event 路径会传 true)
//   (2) _updateStreamingIndicator 创建"还在生成更多回复…"indicator 时
//   (3) loadSessionHistoryToOverlay 末尾的 batch scrollIntoView (Codex 发现):
//       incremental=true throttle 反复触发时不应拍底;incremental=false 切 session
//       时 container 已 innerHTML='' → helper 自然 true → 初次加载行为不退化
function _isCardOverlayAtBottom(el) {
  if (el?._cardFollowController) return el._cardFollowController.isFollowing();
  if (!el) return true;
  return (el.scrollHeight - el.scrollTop - el.clientHeight) < 50;
}

// optimistic user-card：用户在 floating-input 按 Enter 后立即 mount 一张 user 气泡卡。
//   不等 transcript 写盘 + 250ms throttle reload —— 后者经实测 user entry 写盘滞后 1-3s
//   （Claude CLI 等到 LLM call 启动才 append），用户视感 "气泡 5s 才出来"。
//   待真 user turn 从 transcript 解析进来时（mountSessionTurnCard 顶部的 dedup），扫一眼
//   现存 optimistic 卡片，文本匹配的删掉。turn.id 用 'pending-user-' 前缀的临时 id，
//   不进 _sessionTurns Map（不是权威 turn，避免被当作真 turn dedup-replace 链路对象）。
function mountOptimisticUserCard(sessionId, text, kind, options = {}) {
  const container = overlay();
  if (!container) return null;
  if (options.clientSubmissionId) {
    const existing = Array.from(container.querySelectorAll('.turn-card.user[data-optimistic="true"]'))
      .find(card => card.dataset.sessionId === String(sessionId || '') && card.dataset.clientSubmissionId === options.clientSubmissionId);
    if (existing) return existing;
  }
  // 隐藏 placeholder 而非删除 — 后续 turn-complete-event / applyViewMode
  // 仍需通过 _cardHistoryHydratedSid 判是否需要全量重载，但保留 DOM 节点做 fallback
  const placeholder = container.querySelector('.msg-overlay-placeholder');
  if (placeholder) placeholder.style.display = 'none';

  const optimisticId = 'pending-user-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const turn = prepareTurnForRender(sessionId, { id: optimisticId, role: 'user', text, ts: Date.now(), kind,
    clientSubmissionId: options.clientSubmissionId });
  let cardEl;
  try {
    const tmp = doc.createElement('div');
    tmp.innerHTML = renderTurnCard(turn, cardActionContext(container, sessionId));
    cardEl = tmp.firstElementChild;
  } catch (err) {
    console.warn('[mountOptimisticUserCard] renderTurnCard threw:', err);
    return null;
  }
  if (!cardEl) return null;
  cardEl.dataset.sessionId = String(sessionId || '');
  cardEl.dataset.optimistic = 'true';
  cardEl.dataset.optimisticText = text;
  if (options.clientSubmissionId) cardEl.dataset.clientSubmissionId = options.clientSubmissionId;
  cardEl.dataset.submittedAt = String(turn.ts);

  // 插在 streaming-indicator 之前（与 mountSessionTurnCard 一致），保证位置正确
  // 2026-05-24：必须用 `:scope > .streaming-indicator` 限定为 container 直接子。
  // 否则 W15 v2 把 indicator 迁进 turn-card.turn-head 后，querySelector 递归到嵌套
  // 节点 → insertBefore 撞 ref 非直接子节点抛 NotFoundError → mount 链路被静默吞掉。
  const streamingTail = container.querySelector(':scope > .streaming-indicator');
  if (streamingTail) container.insertBefore(cardEl, streamingTail);
  else container.appendChild(cardEl);
  refreshCardActions();
  scheduleModelLoads();
  postProcessCardMath(cardEl);
  if (updateStreamingIndicator) updateStreamingIndicator(sessionId);

  // 用户主动发了一条消息 → 一定希望看到自己刚发的气泡；不走 _wasAtBottom 守卫
  if (container._cardFollowController) {
    container._cardFollowController.follow();
    return cardEl;
  }
  try {
    cardEl.scrollIntoView({ behavior: 'auto', block: 'end' });
  } catch {
    container.scrollTop = container.scrollHeight;
  }
  // `scrollIntoView` can target an outer ancestor while the absolute card
  // overlay is still being laid out. A user-authored send is an explicit jump
  // to the newest question, so pin the actual overlay now and for two frames;
  // this also survives the streaming-chip move and optimistic-card styling.
  const pinToNewestQuestion = () => { container.scrollTop = container.scrollHeight; };
  pinToNewestQuestion();
  const raf = win && typeof win.requestAnimationFrame === 'function'
    ? win.requestAnimationFrame.bind(win)
    : (callback) => setTimeout(callback, 0);
  raf(() => {
    pinToNewestQuestion();
    raf(pinToNewestQuestion);
  });
  return cardEl;
}
if (!options.root) win._mountOptimisticUserCard = mountOptimisticUserCard;

// 会话此刻在跑、且这张卡属于本次运行（不是重启前遗留的旧回合）：空正文时显示「正在生成…」，不显示任何「没有正文 / 已完成」占位。
// 回合是否收尾只作参考：Claude Code 流式期间 stop_reason 为 null、Codex 为 inProgress，都算没收尾；
// 已收尾（end_turn 等）但会话仍在跑的空卡，多半是正文还在路上，同样写「正在生成…」，会话停下后再按实际给占位。
// 「在跑」看多个信号：运行时真相、会话状态（running / busy / streaming）、最近 8 秒有输出，任一成立即算。
// 会话停了、这一轮确实没有任何文字时的如实占位（不再说「可切到后台终端查看」：卡片拿不到也说不清终端里有没有）。
const NO_TEXT = '这一轮没有输出文字';
// 思考内容：字符串非空，或数组 / 对象里有东西，都算有内容。
function hasThinkingContent(thinking) {
  if (typeof thinking === 'string') return !!thinking.trim();
  if (Array.isArray(thinking)) return thinking.some(hasThinkingContent);
  if (thinking && typeof thinking === 'object') return Object.values(thinking).some(v => typeof v === 'string' ? !!v.trim() : hasThinkingContent(v));
  return false;
}
function sessionLooksRunning(session) {
  if (!session) return false;
  try { if (require('../core/session-runtime-truth').sessionRuntimeIsActive(session)) return true; } catch { /* 读不到运行时真相时看其他信号 */ }
  if (['running', 'busy', 'streaming', 'working', 'thinking'].includes(String(session.status || session.state || '').toLowerCase())) return true;
  const last = Math.max(Number(session.lastOutputAt) || 0, Number(session.nativeFeedback?.receivedAt) || 0, Number(session.lastActivityAt) || 0);
  return Number.isFinite(last) && last > 0 && Date.now() - last < 8000;
}
// 精要折叠（renderer/conversation-message-view.js renderBriefFold）要知道的回合状态。
// 看着它写完的回答（渲染时还在输出）本次运行里不再自动折起，免得当面收起；写了分界标记的照常折。
// 编号之外再按开头 120 字记一份：写完后临时编号会换成正式编号，还是同一条。切到别的会话再回来算重新打开，照常折。
const _briefWatched = new Map(); // 会话 → Set
const _briefLeft = new Map(); // 离开的会话 → 当时正看着写完的那几条
let _briefActive = null;
const BRIEF_ENDED = new Set(['end_turn', 'stop', 'stop_sequence', 'completed', 'complete', 'task_complete', 'success', 'failed', 'interrupted', 'cancelled', 'error', 'max_tokens']);
// 没写完的：一律不折，已收到的内容全部露出来。Codex 的结局有时只在 deliveryContext 里。
const BRIEF_BROKEN = new Set(['interrupted', 'cancelled', 'aborted', 'turn_aborted', 'failed', 'error', 'task_error', 'max_tokens']);
function briefLive(turn, sessionId) { return !BRIEF_ENDED.has(turn?.stopReason) && !BRIEF_ENDED.has(turn?.deliveryContext?.stopReason) && turn?.nativeOutcome !== 'completed' && liveEmptyTurn(turn, sessionId); }
const BRIEF_ALWAYS_OPEN_KEY = 'hub.cardBriefFold.alwaysOpen';
function briefFoldAlwaysOpen() { try { return win.localStorage?.getItem(BRIEF_ALWAYS_OPEN_KEY) === '1'; } catch { return false; } }
// 离开一个会话，「正看着写完」就作废，回来时照常折。切换会话时由界面直接调用：切到还没有回答的新会话时没有卡片要画，光靠画卡片发现不了离开。
function noteActiveSession() {
  const active = getActiveSessionId();
  if (active === _briefActive) return active;
  const left = String(_briefActive ?? ''), seen = _briefWatched.get(left);
  if (seen) { _briefLeft.set(left, seen); _briefWatched.delete(left); }
  _briefActive = active;
  return active;
}
// 切回会话时界面直接取回存着的旧卡片、不重画：把离开前「正看着写完」没折的那几张重画一次。
function refoldReturned(sessionId) {
  const sid = String(sessionId || ''), left = _briefLeft.get(sid);
  if (!left) return;
  _briefLeft.delete(sid);
  for (const [id, turn] of state._sessionTurns || []) if (turn?.role !== 'user' && briefKeys(turn).some(key => left.has(key))) rerenderTurn(id);
}
// 输出时可能是临时编号、写完换成正式编号，所以同时按编号和开头认。
function briefKeys(turn) { const text = String(turn?.text || ''); return [turn?.id && 'id:' + turn.id, text.length >= 120 && 'head:' + text.slice(0, 120)].filter(Boolean); }
function briefFoldState(turn, sessionId) {
  const active = noteActiveSession();
  const live = briefLive(turn, sessionId), sid = String(sessionId || ''), keys = briefKeys(turn);
  if (live && String(active || '') === sid) { if (!_briefWatched.has(sid)) _briefWatched.set(sid, new Set()); keys.forEach(key => _briefWatched.get(sid).add(key)); }
  return { live, watched: keys.some(key => _briefWatched.get(sid)?.has(key)), alwaysOpen: briefFoldAlwaysOpen(),
    incomplete: turn.stopped === true || [turn.nativeOutcome, turn.stopReason, turn.deliveryContext?.stopReason, turn.deliveryContext?.nativeOutcome].some(x => BRIEF_BROKEN.has(x)) };
}

function liveEmptyTurn(turn, sessionId) {
  if (!turn || ['interrupted', 'failed'].includes(turn.nativeOutcome)) return false;
  const session = getSessionContext(sessionId);
  if (!sessionLooksRunning(session)) return false;
  const startedAt = session?.runStartedAt || session?.runtimeTruth?.startedAt;
  return !(Number.isFinite(startedAt) && Number.isFinite(turn.ts) && turn.ts < startedAt);
}

function turnRenderSignature(turn, sessionId) {
  if (!turn) return '';
  const raw = JSON.stringify({
    role: turn.role || '',
    ...(turn.dshRetrying ? {dshRetrying:true} : {}),
    stopped: turn.stopped === true,
    nativeUserRecordId: turn.nativeUserRecordId || '',
    queuedSupplement: turn.queuedSupplement === true,
    inherited: turn.inherited === true,
    logicalTurnId: turn.logicalTurnId || '',
    phase: turn.phase || '',
    attachments: turn.attachments || null,
    attachmentCwd: turn.attachmentCwd || null,
    deliveryContext: turn.deliveryContext || null,
    nativeOutcome: turn.nativeOutcome || null,
    ...(turn.dshForkable ? { dshForkable: true, forkOutcome: turn.deliveryContext?.nativeOutcome } : {}),
    text: turn.text || '',
    ts: turn.ts || null,
    replySegments: (turn.replySegments || []).map(segment => segment.ts),
    model: turn.model || '',
    kind: turn.kind || '',
    thinking: turn.thinking || '',
    stopReason: turn.stopReason || '',
    liveEmpty: !String(turn.text || '').trim() && liveEmptyTurn(turn, sessionId),
    // 精要折叠随「还在输出」「以后都展开」变化（写完那一刻文字没变也要重画成折叠后的样子）。
    ...(turn.role !== 'user' && (String(turn.text || '').length > 400 || /hub:detail/i.test(turn.text || '')) ? { briefLive: briefLive(turn, sessionId), briefOpen: briefFoldAlwaysOpen() } : {}),
    durationMs: turn.durationMs || null,
    tsEnd: turn.tsEnd || null,
    toolCalls: Array.isArray(turn.toolCalls) ? turn.toolCalls : [],
    usage: turn.usage || null,
    turnSpeed: turn.turnSpeed || null,
    promptReceipt: turn.promptReceipt || '',
    phoneOrigin: turn.phoneOrigin === true,
    chatProcessMessages: turn.chatProcessMessages || null,
    // 结构化会话才有（其他会话两项都为空，签名与原来一致）。
    ...(turn.liveCard ? { liveCard: require('./turn-live-status').liveCardSignature(turn.liveCard) } : {}),
    ...(turn.receiptCompact ? { receiptCompact: true } : {}),
  });
  let hash = 2166136261;
  for (let i = 0; i < raw.length; i++) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `${raw.length}:${hash >>> 0}`;
}

function mountSessionTurnCard(sessionId, turn, opts = {}) {
  if (turn && (Array.isArray(turn.displayMessages) || (!turn.simpleChat && turn.role==='assistant' && turn.thinking))) {
    let last = null;
    for (const message of require('./simple-chat-display').displayChatTurns([turn])) {
      last = mountSessionTurnCard(sessionId, message, opts) || last;
    }
    return last;
  }
  // 1. validate inputs
  if (!turn || !turn.id || !turn.role) {
    console.warn('[mountSessionTurnCard] invalid turn (missing id/role):', turn);
    return null;
  }
  turn = prepareTurnForRender(sessionId, turn, opts);
  // 2. resolve container
  const container = opts.container || overlay();
  if (!container) {
    console.warn('[mountSessionTurnCard] container not found (msg-overlay missing)');
    return null;
  }
  // 历史分页先挂进离屏容器：整页的操作按钮、负载提示、运行指示由加载方在挂完后统一刷新一次，
  // 这里逐张刷会把页面上全部旧卡再翻一遍，会话越长越慢。
  const staged = !!opts.container && opts.container !== overlay();
  // defensive init (spec1 also does this at line ~1545, but be paranoid)
  if (!state._sessionTurns) state._sessionTurns = new Map();

  // optimistic user-card dedup：真 user turn 从 transcript 进来时，扫现存
  //   optimistic 占位卡，文本相同则删掉（让真卡片接替）。trim 比较两端容差。
  if (turn.role === 'user' && !opts.deferOptimisticReconcile && !container.querySelector(`.turn-card[data-turn-id="${cssEscape(turn.id)}"]`))
    reconcileOptimisticUserCards(sessionId, [turn], { container, kind: opts.kind });

  // provisional assistant-card dedup：turn-complete 时 transcript 常常还没落盘，
  //   renderer 会先用合成 id（turn-<时间戳>）挂一张兜底卡。随后的 backfill 用真实
  //   id 再挂一次，两个 id 不同 → 同一条回答重复出现。真卡到达时把兜底卡撤掉。
  //   文本用「前缀匹配」而非全等：兜底卡的文本来自 turn-complete 事件的纯文本，
  //   真卡是结构化解析（可能多出工具调用等），两者不会逐字相同。
  let provisionalRemoved = false;
  if (turn.role === 'assistant') {
    const sidStr = String(sessionId || '');
    const realText = (turn.text || '').trim();
    container.querySelectorAll('.turn-card.assistant[data-provisional="true"]').forEach(prov => {
      if (prov.dataset.sessionId !== sidStr) return;
      if (prov.dataset.turnId === turn.id) return;   // 就是它自己，别自杀
      const provText = (prov.dataset.provisionalText || '').trim();
      if (!provText) { prov.remove(); return; }
      if (!realText) return;
      const a = provText.slice(0, 200);
      const b = realText.slice(0, 200);
      if (a === b || realText.startsWith(provText) || provText.startsWith(realText)) { prov.remove(); provisionalRemoved = true; }
    });
  }

  // dedup with in-place patch：同 turnId 已在 DOM 时，不是 skip，而是在同一根节点内更新。
  // 原因：W5 后一个 logical turn 包含多个 raw entries，streaming 新 entry 合并进来时
  // turn.id 不变（取首条 entry uuid）但内容已变（toolCalls 多了 / text 长了 / tsEnd 变 /
  // mergedCount 增加）。skip 会让用户看不到新工具调用；replace 让卡片 in-place 更新。
  // 这样展开态、选区、滚动意图与绑定在根节点上的 UI 状态都能保留。
  const existing = container.querySelector(`.turn-card[data-turn-id="${cssEscape(turn.id)}"]`);
  if (existing) {
    const turnForRender2 = turnWithSessionKind(turn, opts.kind);
    const prevTurn = state._sessionTurns.get(turn.id);
    const prevSig = _turnRenderSigs.get(turn.id) || turnRenderSignature(prevTurn, sessionId);
    const nextSig = turnRenderSignature(turnForRender2, sessionId);
    if (prevSig === nextSig && !existing.classList.contains('turn-render-error')) {
      state._sessionTurns.set(turn.id, turnForRender2);
      _turnRenderSigs.set(turn.id, nextSig);
      // 负载不参与正文签名；相同回答也要更新这个独立节点。
      scheduleModelLoads();
      refreshCardActions();
      publishTurnPresentation(sessionId, turnForRender2); afterLiveCardMount(sessionId, turnForRender2);
      if (typeof updateStreamingIndicator === 'function') updateStreamingIndicator(sessionId);
      // 撤掉的兜底卡可能正把这张真卡收在「阶段汇报」里：重算一次，免得真卡一直藏着。
      if (provisionalRemoved) require('./conversation-message-view').syncResponseNeighbors(existing);
      return existing;
    }
    let newCard = null;
    try {
      const tmp2 = doc.createElement('div');
      tmp2.innerHTML = renderTurnCard(turnForRender2, cardActionContext(container, sessionId));
      newCard = tmp2.firstElementChild;
    } catch (err) {
      console.warn('[mountSessionTurnCard replace] renderTurnCard threw:', err);
      return null;
    }
    if (!newCard) return null;
    const patchedCard = patchTurnCardInPlace(existing, newCard, sessionId);
    if (!patchedCard) return null;
    state._sessionTurns.set(turn.id, turnForRender2);
    refreshCardActions();
    _turnRenderSigs.set(turn.id, nextSig);
    scheduleModelLoads();
    publishTurnPresentation(sessionId, turnForRender2); afterLiveCardMount(sessionId, turnForRender2);
    if (patchedCard.classList?.contains?.('bridge-msg')) bridgeThreads.schedule(container);
    return patchedCard;
  }

  // 3. merge kind through to renderTurnCard without mutating caller's turn
  const turnForRender = turnWithSessionKind(turn, opts.kind);

  // 4. build wrapper element from HTML string
  let cardEl = null;
  try {
    const tmp = doc.createElement('div');
    tmp.innerHTML = renderTurnCard(turnForRender, cardActionContext(container, sessionId));
    cardEl = tmp.firstElementChild;
  } catch (err) {
    console.warn('[mountSessionTurnCard] renderTurnCard threw:', err);
    return null;
  }
  if (!cardEl) {
    console.warn('[mountSessionTurnCard] renderTurnCard produced empty HTML for turn', turn.id);
    return null;
  }

  // multi-session safety: tag the DOM with sessionId for per-session cleanup
  cardEl.dataset.sessionId = String(sessionId || '');

  // 5. insert into container — Spec 3 W16：streaming indicator 必须在末尾，
  // 所以新卡插在 indicator 之前（如果存在）
  // 2026-05-06 maintainer scroll-respect-user：append 前先记录用户是否在底部,给 step 9 用
  // 2026-05-24：必须用 `:scope > .streaming-indicator` 限定为 container 直接子。
  // W15 v2 (_updateStreamingIndicator) 把 indicator 迁进 turn-card.turn-head 后，
  // 普通 querySelector 会递归命中嵌套节点 → insertBefore 撞 ref 非直接子抛
  // NotFoundError → for 循环中断后续 turn 全丢，外层 .catch 静默吞。
  const _wasAtBottom = _isCardOverlayAtBottom(container);
  const _streamingTail = container.querySelector(':scope > .streaming-indicator');
  if (opts.before && opts.before.parentNode === container) {
    // 增量刷新补回的较早卡片（例如手机发的话）插在已显示的更晚卡片之前，保持时间顺序。
    container.insertBefore(cardEl, opts.before);
  } else if (_streamingTail) {
    container.insertBefore(cardEl, _streamingTail);
  } else {
    container.appendChild(cardEl);
  }

  // 6-7. Shared post processing. Keeping this in one function ensures new
  // cards and in-place streaming patches receive identical behavior.
  _postProcessTurnCard(cardEl, sessionId);
  if (cardEl.classList?.contains?.('bridge-msg')) bridgeThreads.schedule(container);
  // 相邻团队消息合并成一组（renderer/notice-groups.js）；普通卡片也要重算，它可能把一组断开。
  noticeGroups.schedule(container);

  // 8. register in _sessionTurns (turnId → turn) — keep spec1 Map shape
  // Use turnForRender (kind merged) so rerenderTurn won't lose kind on fold/unfold
  state._sessionTurns.set(turn.id, turnForRender);
  if (!staged) refreshCardActions();
  _turnRenderSigs.set(turn.id, turnRenderSignature(turnForRender, sessionId));
  if (!staged) scheduleModelLoads();
  publishTurnPresentation(sessionId, turnForRender); afterLiveCardMount(sessionId, turnForRender);

  // 9. autoScroll — 2026-05-06 maintainer scroll-respect-user:仅当用户原本在底部时才滚
  //   (向上翻历史时不打断,避免被新 turn 拍回底部)
  if (opts.autoScroll && _wasAtBottom) {
    if (container._cardFollowController) container._cardFollowController.request();
    else try {
      cardEl.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } catch {
      // older browsers without smooth-scroll options: fall back to plain scroll
      container.scrollTop = container.scrollHeight;
    }
  }

  // Spec 3 · W16：cardCount 变化 → indicator 文案需切（"正在思考"→"还在生成更多"）
  if (!staged && typeof updateStreamingIndicator === 'function') updateStreamingIndicator(sessionId);

  // 10. return cardEl
  return cardEl;
}
if (!options.root) win._mountSessionTurnCard = mountSessionTurnCard;


// click handler — code-copy + code-expand/collapse
listen('click', (e) => {
  if (!options.root && e.target.closest('[data-split-secondary]')) return;
  if (cardMedia.onClick(e)) return;
  const responseCopy = e.target.closest('[data-action="conversation-response-copy"]');
  if (responseCopy) {
    e.preventDefault();e.stopPropagation();
    const text=require('./conversation-message-view').responseCards(responseCopy.closest('.turn-card'))
      .filter(card=>card.dataset.phase!=='activity')
      .map(card=>require('./visible-card-text').copyableCardText(card.querySelector('.turn-body'))).filter(Boolean).join('\n\n');
    Promise.resolve(clipboardApi.writeText(text)).then(()=>{responseCopy.textContent='已复制';})
      .catch(error=>{responseCopy.textContent='复制失败';console.warn('[conversation-response-copy]',error);});
    return;
  }
  // 每段回复 / 长消息悬停的「复制 ▾」（2026-12-09）：只复制这一段。
  if (require('./reply-copy-menu').handleClick(e, { copyText: replyCopyText, notify: options.notify, doc, win,
    getCwd: host => getSessionContext(host.closest('.turn-card')?.dataset.sessionId)?.cwd || null })) return;
  const messageCopy = e.target.closest('[data-action="conversation-copy"]');
  if(messageCopy) {
    e.preventDefault();e.stopPropagation();
    const text=require('./visible-card-text').copyableCardText(messageCopy.closest('.conversation-entry'));
    Promise.resolve(clipboardApi.writeText(text)).then(()=>{messageCopy.textContent='已复制';})
      .catch(error=>{messageCopy.textContent='复制失败';console.warn('[conversation-copy]',error);});
    return;
  }
  const copyBtn = e.target.closest('[data-action="code-copy"]');
  if (copyBtn) {
    const code = copyBtn.parentElement.querySelector('pre code');
    if (code) {
      Promise.resolve(clipboardApi.writeText(code.textContent)).then(() => {
        copyBtn.textContent = '✓ Copied';
        setTimeout(() => copyBtn.textContent = '📋 Copy', 1500);
      }).catch(error => { copyBtn.textContent = '复制失败'; console.warn('[code-copy]', error); });
    }
    return;
  }
  const toggleBtn = e.target.closest('[data-action="code-expand"], [data-action="code-collapse"]');
  if (toggleBtn) {
    const wrap = toggleBtn.closest('.code-block-wrap');
    const key = wrap.dataset.codeKey;
    const want = toggleBtn.dataset.action === 'code-expand';
    _foldedCodesState.set(key, want);
    const pre = wrap.querySelector('pre');
    pre.style.display = want ? '' : 'none';
    // 档位折叠时推迟的高亮：第一次展开才做。
    const pendingCode = want ? pre.querySelector('code[data-pending-highlight]') : null;
    if (pendingCode) {
      const lang = pendingCode.dataset.pendingHighlight;
      delete pendingCode.dataset.pendingHighlight;
      if (win.Prism && win.Prism.languages[lang]) { try { pendingCode.innerHTML = win.Prism.highlight(pendingCode.textContent, win.Prism.languages[lang], lang); } catch {} }
    }
    if (want) {
      toggleBtn.dataset.action = 'code-collapse';
      toggleBtn.textContent = `▾ 折叠 (${wrap.dataset.lines} 行)`;
    } else {
      toggleBtn.dataset.action = 'code-expand';
      toggleBtn.textContent = `▸ 展开 ${_codeFoldThreshold} of ${wrap.dataset.lines} 行 · ${wrap.dataset.lang}`;
    }
  }
});



  // === 结构化会话卡片实况：Claude 卡内批准、实况计时 ===
  // 批准按钮读点击当下会话里的同一条请求再回应，走和输入框旁面板相同的 claude-native:respond。
  const livePermIpc = options.ipcRenderer || bridgeIpc;
  listen('click', (e) => {
    const button = e.target.closest?.('.turn-perm [data-action^="perm-"]');
    if (!button) return;
    e.preventDefault(); e.stopPropagation();
    const box = button.closest('.turn-perm');
    const card = box.closest('.turn-card');
    const session = getSessionContext(card?.dataset.sessionId);
    const error = box.querySelector('.turn-perm-error');
    const action = button.dataset.action.replace(/^perm-/, '');
    box.querySelectorAll('button').forEach(b => { b.disabled = true; });
    box.dataset.pending = action;
    if (error) error.textContent = '';
    const note = box.querySelector('.turn-perm-note')?.value || '';
    require('./turn-live-status').respondClaudePermission(livePermIpc, session, box.dataset.requestId, action, action === 'deny' ? note : '')
      .catch(failure => {
        delete box.dataset.pending;
        box.querySelectorAll('button').forEach(b => { b.disabled = false; });
        if (error) error.textContent = failure.message;
      });
  });
  // 卡内拒绝理由里回车 = 带着理由拒绝；批准只能点按钮。
  listen('keydown', (e) => {
    const field = e.target.closest?.('.turn-perm input.turn-perm-note');
    if (!field || e.key !== 'Enter' || e.isComposing || e.shiftKey) return;
    e.preventDefault(); e.stopPropagation();
    field.closest('.turn-perm')?.querySelector('[data-action="perm-deny"]:not(:disabled)')?.click();
  });
  // 拒绝理由 / 计划修改意见：边打边记，卡片重画批准框后原样填回。
  listen('input', (e) => {
    const field = e.target.closest?.('.turn-perm .turn-perm-note');
    if (!field) return;
    require('./turn-live-status').setPermNote(field.closest('.turn-perm').dataset.requestId, field.value);
  });
  // 统计行「▸ 工具 N 条」：展开卡片头的工具明细并滚过去（明细只有卡头一份，不在底部再画一遍）。
  listen('click', (e) => {
    const btn = e.target.closest?.('[data-foot-tools]');
    if (!btn) return;
    e.preventDefault(); e.stopPropagation();
    const details = btn.closest('.turn-card')?.querySelector('.turn-head details.chat-process');
    if (!details) return;
    // 再点一次收起；按钮箭头跟着变（▸ 收起 / ▾ 展开）。
    details.open = !details.open;
    btn.setAttribute('aria-expanded', String(details.open));
    const arrow = btn.firstChild;
    if (arrow && arrow.nodeType === 3) arrow.nodeValue = arrow.nodeValue.replace(/^[▸▾]/, details.open ? '▾' : '▸');
    if (details.open) try { details.scrollIntoView({ block: 'nearest' }); } catch { /* 卡片已不在视图 */ }
  });
  // 实况条的计时每秒原地走，不为它重画整张卡。
  let liveTicker = null;
  function ensureLiveTicker() {
    if (liveTicker || typeof win.setInterval !== 'function') return;
    liveTicker = win.setInterval(() => {
      const timers = root.querySelectorAll ? root.querySelectorAll('.turn-live-timer[data-live-since]') : [];
      if (!timers.length) { win.clearInterval(liveTicker); liveTicker = null; return; }
      const now = Date.now();
      for (const timer of timers) {
        const text = require('./turn-live-status').fmtElapsed(now - Number(timer.dataset.liveSince));
        if (timer.textContent !== text) timer.textContent = text;
      }
    }, 1000);
  }
  // 卡片里的批准框出现 / 消失后通知输入框旁的 Claude 原生面板：同一条请求只留一处（卡片里有就不在面板重复）。
  const livePermSigs = new Map();
  function afterLiveCardMount(sessionId, turn) {
    const live = turn?.liveCard;
    if (!live) return;
    if (live.live) ensureLiveTicker();
    const sig = (live.requests || []).map(r => r.id).join(',');
    if ((livePermSigs.get(sessionId) || '') === sig) return;
    livePermSigs.set(sessionId, sig);
    try { options.onCardPermChanged?.(sessionId, (live.requests || []).map(r => String(r.id))); } catch {}
  }

  function setCodeFoldThreshold(value) {
    if (typeof value === 'number' && !Number.isNaN(value)) _codeFoldThreshold = value;
  }

  function clearTurnRenderSignatures() {
    _turnRenderSigs.clear();
    _fullActivityTurns.clear();
  }

  return {
    // Search owns a detached read-only view. Never register these historical
    // cards in _sessionTurns or install resend/regen/company actions.
    renderReadOnlyCard(turn) {
      const root = doc.createElement('div');
      root.innerHTML = renderTurnCard({ ...turn, id: `search-preview-${turn.id || ''}` });
      root.querySelectorAll('.turn-actions, [data-action], .reply-copy').forEach(node => {
        if (node.classList.contains('conversation-image-thumb')) { node.removeAttribute('data-action'); node.disabled = true; }
        else node.remove();
      });
      root.querySelectorAll('[data-turn-id]').forEach(node => {
        node.removeAttribute('data-turn-id');
        node.dataset.searchReadonly = 'true';
      });
      // 搜索预览里没有收起的必要：命中的话可能就在详情里。
      root.querySelectorAll('details.brief-detail').forEach(details => { details.open = true; });
      postProcessCardMath(root);
      return root;
    },
    dispose() { disposed = true; if (onMathReady) { try { win.removeEventListener(MATH_READY_EVENT, onMathReady); } catch {} onMathReady = null; } markdownCache.clear(); clearModelLoadTimeout(modelLoadTimer); for (const [type, handler] of listeners) root.removeEventListener(type, handler); detailControls.dispose(); reconciledUserIds.clear(); optimisticUserAliases.clear(); },
    refreshModelLoads,
    noteActiveSession,
    refoldReturned,
    latestUserCard,
    markUserStopped,
    renderToolCluster,
    confirmCardResend,
    renderTurnCard,
    // 单测用：按会话把回合投影成卡片要画的样子（tests/unit-turn-card-structured-snapshot.test.js 钉住非结构化会话逐字节不变）。
    prepareTurnForRender,
    refreshCardActions,
    scheduleModelLoads,
    rerenderTurn,
    postProcessCardCodeBlocks,
    postProcessCardMath,
    _cardMedia: cardMedia,
    postProcessLongTextFold,
    postProcessToolResults,
    mountTurnCard,
    isCardOverlayAtBottom: _isCardOverlayAtBottom,
    mountOptimisticUserCard,
    reconcileOptimisticUserCards,
    reconcileCommandUserCards,
    turnRenderSignature,
    mountSessionTurnCard,
    setCodeFoldThreshold,
    clearTurnRenderSignatures,
  };
}

module.exports = { createTurnCardRenderer, turnWithSessionKind };
