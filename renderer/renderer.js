// webUtils.getPathForFile 是 Electron 32+ 取代 File.path 的唯一入口（41 里 File.path
// 已经是 undefined）。粘贴剪贴板文件要靠它拿绝对路径。
const { ipcRenderer, clipboard, nativeImage, shell, webFrame, webUtils } = require('electron');
// 窗口最小化/收托盘时界面也知道自己「看不见」（主窗口关了后台节流，原生 document.hidden 永远是 false；见该模块注释）。
const realVisibility = (() => { try { return require('./real-visibility.js').installRealVisibility({ ipc: ipcRenderer }); } catch (error) { console.warn('[real-visibility]', error && error.message); return null; } })();
// 公式组件 katex 按需加载（包5#3）：页面不再预先解析约 270 KB 的 katex；卡片里真有公式时才加载，之后由真正的渲染函数接手。
const lazyMath = (() => { try { return require('./lazy-scripts.js').installLazyMath({ doc: document, win: window }); } catch (error) { console.warn('[lazy-math]', error && error.message); return null; } })();
const accountRisk = require('./account-risk-state');
accountRisk.subscribe(() => {
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    bar._paintClaudeAccount?.(); bar._paintCodexAccount?.(); bar._paintAntigravityAccount?.();
  }
});
void accountRisk.connect(ipcRenderer);
// Isolated E2E only: keep test copies/pastes off the user's system clipboard.
if (process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD_ACTIVE === '1') {
  require('./e2e-fake-clipboard.js').installRendererFakeClipboard({ electron: require('electron'), navigator });
}
const fs = require('fs');
const { isCodexSession, isNativeSession, acceptNativeSnapshot } = require('../core/codex-native-runtime.js');
const { isNativeAgent } = require('../core/native-agent-runtime.js');
const { isPtyAgentSession, isStructuredBackend } = require('../core/agent-runtime-mode.js');
const { installHiddenRenderGuard } = require('./xterm-hidden-render-guard.js');
const { setBehindCardsPaused } = require('./xterm-card-pause.js');
const { installSharedWidthCache } = require('./xterm-shared-width-cache.js');
// 无限循环动画只动一小会儿就停（整窗按刷新率重画的根源，见 animation-budget.js）。
try { window.__hubAnimationBudget = require('./animation-budget.js').installAnimationBudget(); } catch (error) { console.warn('[animation-budget]', error && error.message); }
// 「思考中 / 工作中」的流光每 8 秒扫一遍（有限次动画，不进上面的预算；见 sweep-pulse.js）。
try { require('./sweep-pulse.js').installSweepPulse(); } catch (error) { console.warn('[sweep-pulse]', error && error.message); }
// 公司版默认回到 9 月的「后台」路径：终端按实际尺寸常驻在卡片下面，点后台只藏卡片层（见 core/backstage-path.js）。
const BACKSTAGE_KEEPS_TERMINAL = require('../core/backstage-path.js').keepsTerminalBehindCards();
// 主面板的终端此刻是否「收起」：10 月路径下卡片视图里终端不显示、不调尺寸；9 月路径下它一直在卡片下面活着。
function primaryTerminalDormant() { return currentView !== 'pty' && !sessionSplit?.isBackstage() && !BACKSTAGE_KEEPS_TERMINAL; }
// 草稿写进 Main 的草稿库：原生会话和 PTY 的 Claude/Codex 会话都算（同一个 Hub 会话 id）。
const hasDurableDraft = session => isNativeAgent(session) || isPtyAgentSession(session) || session?.channelPrimary === 'structured';
const { recordNativeContent, promptReceipt } = require('../core/native-feedback.js');
const { createCodexNativeControls, pruneQuestionDrafts } = require('./codex-native-controls.js');
const pasteChips = require('./composer-paste-chips.js');
const { createCodexBackstage } = require('./codex-backstage.js');
const path = require('path');
const { isClaudeFamily, isAiKind, isPasteSensitive, isCodexSessionKind: isCodexKind, isKimiCliKind, isCodeAgentKind } = require('../core/ai-kinds.js');
const {
  buildSessionResumeMeta,
  claudeSessionAccountMeta,
  sessionModelId,
  supportsForkSession,
} = require('../core/session-capabilities.js');
const {
  buildComposerRailModel,
  buildComposerStatusModel,
  composerThinkingChip,
} = require('../core/session-status-summary.js');
const {
  formatAbsoluteTime,
  formatBeijingMonthDay,
} = require('./format-time.js');
const { marked } = require('marked');
const DOMPurify = require('dompurify');
const { fileURLToPath } = require('url');
const { extractVisibleCardText, copyableCardText } = require('./visible-card-text.js');
const cardQuote = require('./card-quote.js');
const { applyCardDisplaySettings } = require('./card-display-settings.js');
const {
  GC_WORKING_FRESH_MS,
  isGroupChatMemberRunning,
} = require('../core/groupchat-running-state.js');
const { acceptGroupChatEvent } = require('./groupchat-event-revision.js');
let _cardContentSkip = null;
let _appliedCardFont = '';
const applyHubCardDisplaySettings = (config) => {
  const applied = applyCardDisplaySettings(document, config);
  // Font changes the height of cards which are not rendered right now. The settings
  // dialog applies on every open and close, so unchanged values must not remeasure.
  const font = `${applied.cardFontSize}|${applied.cardFontFamily}`;
  if (font !== _appliedCardFont) { _appliedCardFont = font; _cardContentSkip?.remeasure(); }
  return applied;
};
applyHubCardDisplaySettings();
function recomputeTranscriptContextSessions() {
  if (typeof sessions === 'undefined' || !sessions) return;
  const fallback = require('../core/claude-context-fallback');
  for (const s of sessions.values()) {
    if (!s || s.contextSource !== 'transcript' || !s.sessionUsage) continue;
    const ctx = fallback.transcriptContext(s, s.sessionUsage);
    if (ctx) Object.assign(s, { contextPct: ctx.contextPct, contextUsed: ctx.contextUsed });
  }
}
ipcRenderer.invoke('get-hub-config-raw')
  .then(config => {
    applyHubCardDisplaySettings(config ?? {});
    require('./card-prefix-fork').setEnabled(config?.codeagentPrefixBranch !== false);
    if (config?.modelContextOverrides) {
      require('../core/unified-model-pool').setRuntimeContextOverrides(config.modelContextOverrides);
      try { recomputeTranscriptContextSessions(); } catch {}
      try { updateActiveMetricsRow(); } catch {}
      try { updateFloatingBarState(); } catch {}
      try { scheduleSessionListRender(); } catch {}
    }
    // 界面进程也认得「Hub 工作文件根目录」：卡片上的产物识别、聊天记录不当产物，与主进程一致（审查 P1）。
    if (config?.workFileRootState) require('../core/work-file-root').adoptFromEnv({ [require('../core/work-file-root').STATE_ENV]: config.workFileRootState });
  })
  .catch(() => {});
ipcRenderer.on('model-pool:context-overrides-changed', (_e, payload) => {
  require('../core/unified-model-pool').setRuntimeContextOverrides(payload?.overrides || {});
  try { recomputeTranscriptContextSessions(); } catch {}
  try { updateActiveMetricsRow(); } catch {}
  try { updateFloatingBarState(); } catch {}
  try { scheduleSessionListRender(); } catch {}
});
// ── Bug 修复（2026-06-21 maintainer）：marked 默认透传裸 HTML，AI/用户消息正文里的字面
//    <script>/<style>/未闭合 <tag>（含数学 a<b、泛型 List<String>）会被浏览器 HTML
//    解析器当成元素、把后续内容当作其文本吞掉，再被 DOMPurify 整段删除 → 消息正文
//    静默截断/丢失（群聊真实消息 u4 实测 615 字只剩 152 字，丢 75%）。
//    这里把裸 HTML token 统一转义为可见文本：代码块/粗体/链接/列表等正常 markdown 不受
//    影响，DOMPurify 仍作安全兜底。marked 单例被群聊(meeting-room)、会话卡片
//    (turn-card-renderer)、文件预览共用，一处配置即全覆盖。已用真实 marked+DOMPurify
//    管线做 before/after 实测（tools/_gc_render_test）：修复后内容零丢失。
marked.use({
  renderer: {
    html(token) {
      const raw = typeof token === 'string' ? token : (token && (token.text ?? token.raw)) || '';
      // 长回答「精要 / 详情」的分界标记单独成块时不显示（群聊、助理页、分身页没有折叠，也走这里）。
      if (/^\s*<!--\s*hub:detail\s*-->\s*$/i.test(raw)) return '';
      return String(raw)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    },
  },
});
// 中文旁的 **加粗：** 能闭合（卡片、群聊、文件预览共用这个 marked 单例）。
require('./markdown-cjk-emphasis.js').installCjkEmphasis(marked);
const { installScrollDebug } = require('./scroll-debug.js');
const { createMemoPanel } = require('./memo-panel.js');
const { installSessionFirstNavigation } = require('./session-first-navigation.js');
installSessionFirstNavigation();
require('./coldwhite-shell.js').installColdwhiteShell();
require('./rail-categories.js').installRailCategories();
const { createTerminalSearch } = require('./terminal-search.js');
const { mountTerminalPresentation } = require('./terminal-presentation.js');
const {
  createSessionContextMenuController,
  createTerminalContextMenuController,
  supportsRecoverableSessionKind,
} = require('./context-menus.js');
const { createPathLinkContextMenuController } = require('./path-link-context-menu.js');
const { createCardSelectionContextMenuController } = require('./card-selection-context-menu.js');
// 中转工具不随社区版发行；保留同一接口，状态提示改走普通 toast。
const createChatgptBridgeController = () => ({
  init() {},
  pushText: async () => ({ ok: false }),
  pullForInput: async () => false,
  showStatus: (message, tone) => showToast(message, tone),
});
const { resolveXtermOptions, createThemeController } = require('./theme-controller.js');
const {
  forgetViewMode,
  readCardViewSessions,
  rememberViewMode,
  selectionViewModeFor,
  writeCardViewSessions,
} = require('../core/session-view-mode.js');
const { hasPtyTakeoverInput } = require('../core/pty-user-input');
const {
  createTerminalInputController,
  isTerminalProtocolReply,
  isCodexOwnedTranscript,
  navigateCodexTranscript,
} = require('./terminal-input-controller.js');
const { createAccountUsageController } = require('./account-usage-controller.js');
const { createMemoryPanel } = require('./memory-panel.js');
const { createCapabilityPanel } = require('./capability-panel.js');
const { createFileManagerPanel } = require('./file-manager-panel.js');
const { modelClass, modelShort, createModelUiController } = require('./model-ui.js');
const { speedControl } = require('../core/session-speed.js');
const { describeCodexModelTuning } = require('../core/codex-model-catalog.js');
const { createTerminalLinkRegistrar } = require('./terminal-link-provider.js');
const { createPreviewPanelController } = require('./preview-panel-controller.js');
const { createPreviewReturnScroll } = require('./preview-return-scroll.js');
const { createClipboardController } = require('./clipboard-controller.js');
const { createSessionReadyNotifier } = require('./session-ready-notifier.js');
const { createTerminalActivityMonitor } = require('./terminal-activity-monitor.js');
const { deriveSessionRuntimeStatus } = require('./session-runtime-status.js');
const { isTurnComplete, normalizeToolActivity } = require('../core/turn-presentation.js');
const {
  advanceRunningAnimationCandidate,
  classifyTerminalRuntime,
} = require('../core/terminal-runtime-state.js');
const {
  appendStreamDisconnectChunk,
  detectStreamDisconnect,
  markStreamDisconnectAcknowledged,
  shouldRaiseStreamDisconnect,
} = require('../core/stream-disconnect.js');
const { createPastSessionModals, collapseDormantNativeDuplicates } = require('./past-session-modals.js');
const { createKeyboardShortcuts } = require('./keyboard-shortcuts.js');
const { createShellController } = require('./shell-controller.js');
const { createHomeWorkbench } = require('./home-workbench.js');
const { createRenderCoalescer } = require('./render-coalescer.js');
const { createLaunchCenterController } = require('./launch-center-controller.js');
const {
  applyPromptSubmitted,
  applyReplyCompleted,
  applyTurnAborted,
  clearSessionAttention,
  clearSessionCompletedUnread,
  markSessionNeedsUserInput,
  normalizeEventTime,
  sessionHasCompletedUnread,
  sessionNeedsUserInput,
} = require('../core/session-attention-state.js');
const {
  noteReplyTier,
  hookTextTruncated,
  hasPin,
} = require('../core/reply-attention.js');
const {
  STALE_TASK_MS: BACKGROUND_STALE_MS,
} = require('../core/session-activity.js');
const {
  RUNTIME_STARTING,
  RUNTIME_RUNNING,
  RUNTIME_WAITING,
  RUNTIME_COMPLETED,
  RUNTIME_IDLE,
  RUNTIME_FAILED,
  RUNTIME_DORMANT,
  RUNTIME_UNKNOWN,
  CONFIDENCE_AUTHORITATIVE,
  CONFIDENCE_STRONG,
  CONFIDENCE_SEMANTIC,
  CONFIDENCE_FALLBACK,
  CONFIDENCE_INFERRED,
  CONFIDENCE_NONE,
  applySessionRuntimeObservation,
  getSessionRuntimeTruth,
  runtimeTruthSummary,
  sessionRuntimeIsActive,
} = require('../core/session-runtime-truth.js');
const {
  PREVIEW_PATH_RE,
  HUB_IMG_PATH_RE,
  collectPathCandidates,
  classifyLocalPathHref,
  _cleanPathCandidate,
  _normalizeLocalPathForOpen,
  _isDirectoryPathAsync,
  onNetworkPathResolved,
} = require('./path-candidates.js');
// Elements that mentioned a share path not known yet. Re-wrapping only adds
// links to text that is still plain; existing links are skipped.
const _networkPendingWraps = new Map();
// 只记还在页面上的元素：群聊面板整面重画后旧卡片已脱离页面，留在表里会拖住整块旧面板，
// 共享盘连不上时表永远不清空，渲染进程内存只涨不降（2026-12-02 同事反馈 1.9 GB）。
function _rememberNetworkPendingWrap(rootEl, opts) {
  // 调用方要知道「有待查的共享盘路径」时（卡片离屏加工），先告诉它（turn-card-renderer.js 挂进页面后补登记）。
  if (typeof opts?.onNetworkPending === 'function') opts.onNetworkPending();
  if (_networkPendingWraps.size >= 64) {
    for (const el of _networkPendingWraps.keys()) if (!el.isConnected) _networkPendingWraps.delete(el);
  }
  if (rootEl && rootEl.isConnected !== false) _networkPendingWraps.set(rootEl, opts);
}
// 卡片段落级更新：路径链接在离屏新卡上加，待查的共享盘路径要在挂进页面后给页面上的正文补登记（turn-card-renderer.js）。
window.__hubRememberNetworkPendingWrap = _rememberNetworkPendingWrap;
const { isCodexConversationModelId, modelOptionsFor } = require('../core/model-options.js');
const {
  isStableSessionTitle,
  migrateLegacyBranchSessionMeta,
  normalizeLegacyBranchSessionTitle,
  shouldAcceptExternalSessionTitle,
} = require('../core/session-title-guards.js');
const RENDER_STARTUP_TRACE = process.env.HUB_STARTUP_TRACE === '1';
const RENDER_STARTUP_T0 = performance.now();
function traceRendererStartup(msg) {
  if (!RENDER_STARTUP_TRACE) return;
  console.log(`[renderer-startup +${Math.round(performance.now() - RENDER_STARTUP_T0)}ms] ${msg}`);
}
traceRendererStartup('renderer.js start');
const { Terminal } = require('@xterm/xterm');

// DEBUG ONLY. Toggle in DevTools: __scrollDebug.on() / .off().
installScrollDebug(window, __dirname);

const { FitAddon } = require('@xterm/addon-fit');
const { Unicode11Addon } = require('@xterm/addon-unicode11');
const { SearchAddon } = require('@xterm/addon-search');
const { WebglAddon } = require('@xterm/addon-webgl');
const { CanvasAddon } = require('@xterm/addon-canvas');

// --- Shared transcript patterns ---
// Claude Code's user-input prompt line, e.g. "❯ text", "│ ❯ text │", or "> text".
// Includes ASCII '>' because Claude Code v2.1.119 switched the prompt prefix
// from '❯' to plain '>'. Trade-off: assistant markdown blockquotes ("> ...")
// also match — accepted as a known false-positive (rare in practice; AI_MARKERS_RE
// filters reply lines that contain progress glyphs).
const PROMPT_LINE_RE = /^[\s│╭─╮╰╯]*[❯›>]\s+(.+?)(?:\s*[│╯╰╭╮]+\s*)?$/;
// Just the prompt prefix — no capture group. Used when we only need to skip
// prompt lines rather than parse them.
const PROMPT_PREFIX_RE = /^[\s│╭─╮╰╯]*[❯›>]\s+/;
// Emoji Claude Code uses at the start of an AI-reply block. A safety net: if
// we ever mis-match a user prompt line, this filters out lines that are
// clearly assistant output.
const AI_MARKERS_RE = /[⏺●◉◐◑◒◓◔◕]/;
// --- State ---
const sessions = new Map();
const nativeSessionBootstrap = require('./native-session-bootstrap').createNativeSessionBootstrap();
const _runtimeTruthExpiryTimers = new Map();
let activeSessionId = null;
// 右侧账号看板（renderer/account-quota-panel.js：Claude / Codex / Gemini），在 accountUsageController 之后创建。
let claudeQuotaPanel = null;
let sessionSplit = null;
function getFocusedSessionId() { return sessionSplit?.focusedId() || activeSessionId; }
let completionNotificationToggle = null;
let systemResourceUsage = null;
let homeWorkbench = null;
let fileManagerPanel = null;
// 侧栏常驻显示海外代理 + 国产直连的真实公网出口。
// proxy 仍保留配置值，egress 由 main 进程强制分别经代理/直连探测。
let hubProxyInfo = null;
// 2026-05-24 maintainer：DeepSeek 自动命名启用标志。启用时让 DeepSeek 中文标题独占 Claude family
//   session，OSC title（"Greeting in Chinese" 这种 Claude 自带英文摘要）仅作影子记录、不落地。
//   在启动 get-hub-config-raw 回调里根据 cfg.deepseekApiKey 设置。
let _deepseekAutoTitleEnabled = false;
let _cardHistoryHydratedSid = null; // 已完成全量历史卡片加载的 sessionId
const cardHistoryViews = require('./card-history-views').createCardHistoryViews({
  document, getTurns: () => window._sessionTurns,
  setTurns: turns => { window._sessionTurns = turns; },
  clearSignatures: () => turnCardRenderer.clearTurnRenderSignatures(),
});
const _turnCompleteBackfillTimers = new Map(); // sid -> Promise; in-flight guard 防止并发 backfill (2026-05-24 maintainer：原 timer-debounce 改为立即 trigger)
const terminalCache = new Map();
// 控制器自己的兜底写入用未改道的原始 writeText，避免下面改道后绕回自身。
const directClipboard = Object.create(clipboard);
directClipboard.writeText = clipboard.writeText.bind(clipboard);
const clipboardController = createClipboardController({ document, window, clipboard: directClipboard,
  writeTextVerified: (text, formats) => ipcRenderer.invoke('clipboard:write-text', text, formats),
  expandText: pasteChips.expandPasteMarkers,
  selectionMarkdown: win => { const md = require('./markdown-copy'); return md.markdownPreferred() ? md.selectionToMarkdown(win) : ''; } });
clipboardController.init();
require('./clipboard-routing').routeClipboardWrites({ clipboard, navigator,
  copyText: (text, options) => clipboardController.copyText(text, options) });
// xterms are created lazily, then live for exactly as long as their live Hub
// sessions. Switching sessions must not dispose a still-running CLI: doing so
// turns ordinary navigation into a snapshot-replay path and can lose the
// authoritative full-screen TUI frame. Dormant/closed sessions already call
// disposeCachedTerminal, so automatic suspend remains the resource boundary.
const TERMINAL_CACHE_POLICY = 'session-lifecycle';
const MAX_PENDING_TERMINAL_BYTES = 64 * 1024;
const terminalInputController = createTerminalInputController({
  document,
  window,
  ipcRenderer,
  clipboard,
  terminalCache,
  webUtils,
});
const handlePasteForSession = terminalInputController.handlePasteForSession;
const attachContenteditablePasteImage = terminalInputController.attachContenteditablePasteImage;
const setupImageHover = terminalInputController.setupImageHover;
const getTerminalCoords = terminalInputController.getTerminalCoords;
const getInputLineSelection = terminalInputController.getInputLineSelection;
const deleteInputSelection = terminalInputController.deleteInputSelection;
const floatingInputDrafts = new Map();
// sessionId -> { raw, text }：含粘贴块标记的原始草稿。重挂输入框时若草稿没变，按原样把块还原回来，
// 而不是把几千行原文重新铺进 DOM。持久化的草稿仍是展开后的原文（标记跨重启无意义）。
const rawComposerDrafts = new Map();
const nativeDraftControllers = new Map();
const codexAccountUi = require('./composer-codex-account');
// 唤醒即可读、可打字：点开休眠会话立刻画历史和输入框，唤醒期间发的话排队，状态行写当前步骤（renderer/wake-surface.js）。
const wakeSurface = require('./wake-surface').createWakeSurface({
  document,
  getSession: id => sessions.get(id),
  getActiveSessionId: () => activeSessionId,
  onRetry: id => { if (sessions.get(id)?.status === 'dormant') void wakeDormantChecked(id); else wakeSurface.clear(id); },
  // 唤醒进度写在输入框状态行（paintComposer 读 wakeSurface.lineFor），状态一变就重画（按帧合并）。
  onChange: () => scheduleFloatingBarState(),
});
// /compact 进行中的会话（sessionId → 开始时间）：进度只写在状态行「正在压缩上下文 · 已用 N 秒」，不另弹浮层。
const compactingSessions = new Map();
const CODEX_BOTTOM_LOCK_EPSILON = 24;
const CODEX_SCROLL_INTENT_MS = 1500;
const CODEX_PROGRAMMATIC_SCROLL_SUPPRESS_MS = 120;
const AI_PTY_FALLBACK_ARM_MS = 45 * 60 * 1000;
const AI_PTY_FALLBACK_COOLDOWN_MS = 5 * 1000;
const PTY_RUNTIME_SUBMIT_PENDING_MS = 15 * 1000;
// CodeAgent 原生菜单（模型菜单、方向键选择框）：空闲时弹出也算「等你操作」，按 Esc 或选完回到输入框也要能退出等待（2026-11-27 审查）。
const CODEAGENT_MENU_REASONS = new Set(['codeagent-model-menu', 'codeagent-choice-menu']);
// Codex briefly exposes its persistent prompt/context footer between commentary
// and the next tool call. A single such frame is not proof of completion. Hold
// input-ready for a second current-screen observation before closing a turn.
const PTY_INPUT_READY_STABLE_MS = 2 * 1000;

function isTranscriptCliKind(kind) {
  const base = String(kind || '').replace(/-resume$/i, '').toLowerCase();
  return isCodexKind(kind) || isKimiCliKind(kind) || require('../core/acp-profiles').isAcpKind(kind) || base === 'gemini';
}

// DSH 走真实 CLI + PTY：占位气泡和原生记录共用同一个提交编号，权威卡到达时
//   才能按编号认领占位卡（否则每条消息都会留下一张重复气泡）。
function isDshCliSession(session) {
  return session?.agentRuntime === 'pty'
    && String(session?.kind || '').replace(/-resume$/i, '') === 'deepseek-acp';
}

function isLegacyDeepSeekSession(session) {
  return !!(session && session.kind === 'deepseek' && session.ccSessionId && !session.codexSid);
}

function isClaudeRuntimeSession(session) {
  return !!(session && (isClaudeFamily(session.kind) || isLegacyDeepSeekSession(session)));
}

function isAiRuntimeSession(session) {
  return !!(session && (
    isAiKind(session.kind)
    || isPasteSensitive(session.kind)
    || isClaudeRuntimeSession(session)
  ));
}

function clearPtyInputReadyCandidate(session) {
  if (!session) return;
  if (session._ptyInputReadyTimer) {
    clearTimeout(session._ptyInputReadyTimer);
    session._ptyInputReadyTimer = null;
  }
  session._ptyInputReadyCandidate = null;
}

function clearPtyRunningAnimationCandidate(session) {
  if (session) session._ptyRunningAnimationCandidate = null;
}

function schedulePtyInputReadyConfirmation(session, candidate, observedAt) {
  if (!session || !candidate || session._ptyInputReadyTimer) return;
  const delay = Math.max(25, candidate.confirmAt - (Number(observedAt) || Date.now()));
  session._ptyInputReadyTimer = setTimeout(() => {
    session._ptyInputReadyTimer = null;
    const latest = sessions.get(session.id);
    if (!latest || latest !== session || latest._ptyInputReadyCandidate !== candidate) return;
    if (typeof terminalActivityMonitor !== 'undefined') {
      terminalActivityMonitor.observeRuntimeState(session.id, Date.now());
    }
  }, delay);
}

function ptyInputReadyIsStable(session, runtime, observedAt) {
  const at = Number(observedAt) || Date.now();
  const outputAt = Number(session && session._lastOutputTs) || 0;
  const key = `${runtime.reason || 'idle'}\n${runtime.evidence || ''}`;
  let candidate = session._ptyInputReadyCandidate;
  if (!candidate || candidate.key !== key || candidate.outputAt !== outputAt) {
    clearPtyInputReadyCandidate(session);
    candidate = {
      key,
      outputAt,
      firstObservedAt: at,
      confirmAt: at + PTY_INPUT_READY_STABLE_MS,
    };
    session._ptyInputReadyCandidate = candidate;
    schedulePtyInputReadyConfirmation(session, candidate, at);
    return false;
  }
  if (at < candidate.confirmAt) {
    schedulePtyInputReadyConfirmation(session, candidate, at);
    return false;
  }
  clearPtyInputReadyCandidate(session);
  return true;
}

// PTY bytes are a last-resort running signal for AI CLIs. Arm that fallback
// only when Hub has evidence that the user really submitted a prompt; idle TUI
// animations and layout repaints otherwise cannot move a session to 运行中.
function armPtyBurstFallback(sessionId, submittedAt = Date.now()) {
  if (isNativeSession(sessions.get(sessionId))) return;
  const session = sessions.get(sessionId);
  if (session?.runtimeBackend === 'claude-stream-json') return;
  if (!isAiRuntimeSession(session)) return;
  const at = Number(submittedAt) || Date.now();
  session._ptyFallbackArmedAt = at;
  session._ptyFallbackArmedUntil = at + AI_PTY_FALLBACK_ARM_MS;
  session._ptyBurstCooldownUntil = 0;
  session._ptyRuntimeSawRunning = false;
  session._ptyRuntimeState = null;
  session._ptyRuntimeReason = null;
  session._ptyRuntimeEvidence = null;
  clearPtyInputReadyCandidate(session);
  clearPtyRunningAnimationCandidate(session);
  if (session._ptyRuntimePendingTimer) clearTimeout(session._ptyRuntimePendingTimer);
  session._ptyRuntimePendingTimer = setTimeout(() => {
    session._ptyRuntimePendingTimer = null;
    const latest = sessions.get(sessionId);
    if (!latest || latest !== session || latest.status !== 'running' || latest._ptyRuntimeSawRunning) return;
    if (typeof terminalActivityMonitor !== 'undefined') {
      terminalActivityMonitor.observeRuntimeState(sessionId, Date.now());
    }
  }, PTY_RUNTIME_SUBMIT_PENDING_MS);
}

function disarmPtyBurstFallback(sessionOrId, settledAt = Date.now()) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!isAiRuntimeSession(session)) return;
  clearPtyInputReadyCandidate(session);
  clearPtyRunningAnimationCandidate(session);
  // Delayed transcript/hook delivery may carry an older completion timestamp;
  // cooldown starts when Hub actually observes the transition, not in the past.
  const at = Math.max(Number(settledAt) || 0, Date.now());
  if (session._ptyRuntimePendingTimer) {
    clearTimeout(session._ptyRuntimePendingTimer);
    session._ptyRuntimePendingTimer = null;
  }
  session._ptyFallbackArmedUntil = 0;
  session._ptyFallbackArmedAt = 0;
  session._ptyBurstCooldownUntil = at + AI_PTY_FALLBACK_COOLDOWN_MS;
  session._ptyRuntimeSawRunning = false;
  if (session._ptyRuntimeState === 'running') {
    session._ptyRuntimeState = null;
    session._ptyRuntimeReason = null;
    session._ptyRuntimeEvidence = null;
  }
}

function canUsePtyBurstFallback(session, now = Date.now()) {
  if (isNativeSession(session)) return false;
  if (isCodeAgentKind(session?.kind)
      && classifySessionRuntimeFrame(session, terminalActivityMonitor.extractLiveScreenLines(session.id)).state === 'waiting') return false;
  if (!isAiRuntimeSession(session)) return true;
  const at = Number(now) || Date.now();
  return at >= (Number(session._ptyBurstCooldownUntil) || 0)
    && at <= (Number(session._ptyFallbackArmedUntil) || 0);
}

function trackPtyPromptInput(sessionId, data, menuSelection = false) {
  const session = sessions.get(sessionId);
  if (isNativeSession(session)) return;
  if (!isAiRuntimeSession(session)) return;
  const chunk = String(data || '');
  const printable = chunk
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|O.)/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
  const submit = /^(?:\r|\n|\r\n)$/.test(chunk);
  if (/^codex(?:-resume)?$/.test(session.kind)) {
    // xterm 可能逐键交付 /model。只记匹配长度，不保存命令行；额外文字或编辑键按普通输入处理。
    const command = '/model';
    const n = session._ptyModelPrefix ?? 0;
    if (menuSelection || submit || chunk === '\x03' || chunk === '\x15') {
      session._ptyModelPrefix = 0;
      if (menuSelection || !submit || n === command.length) {
        session._ptyDraftInputSeen = false;
        return;
      }
    } else if (n >= 0) {
      session._ptyModelPrefix = command.startsWith(chunk, n) ? n + chunk.length : -1;
    }
  }
  if (printable.trim()) session._ptyDraftInputSeen = true;
  // Newlines inside a bracketed/multiline paste are draft content, not the
  // user's submit key. xterm emits the actual Enter key as its own CR/LF chunk.
  if (submit) {
    if (session._ptyDraftInputSeen) armPtyBurstFallback(sessionId);
    session._ptyDraftInputSeen = false;
  }
}

// 原始内容：粘贴块在这里是 id 标记（见 composer-paste-chips.js）。
// 不用 innerText：粘贴多行后每个空行被存成空段落，innerText 多算一个换行，1 个空行到 CLI 变成 2 个
// （2026-11-29 黄区 E2 S6，PTY 与 Lite 都是 10/10）。按 DOM 取，用户打几个空行就发几个（renderer/contenteditable-text.js）。
function readContenteditableRawText(el) {
  if (!el) return '';
  return require('./contenteditable-text').contenteditableText(el);
}

// 输入框里「用户真正要发的文字」：粘贴块展开成原文。发送、草稿、历史都读这个。
function readContenteditablePlainText(el) {
  return pasteChips.expandPasteMarkers(readContenteditableRawText(el));
}

// Emptiness only. innerText is layout-dependent, so reading it forces a
// synchronous style+layout pass over the whole window; textContent does not.
// paintComposer runs on every session update and keydown runs per keystroke,
// so these checks used to force layout while cards were streaming.
function contenteditableHasText(el) {
  return !!el && /\S/.test(el.textContent || '');
}

// contenteditable 的撤销栈只认 execCommand / 用户输入这类"编辑动作"。
// 以前发送后直接 `inputBox.textContent = ''`，那是纯 DOM 赋值，浏览器不记账，
// 撤销栈当场清空 —— 按 Ctrl+Z 什么也回不来。误发 / 发完想改的时候只能重打一遍。
// 走 selectAll + insertText/delete 就能让原生 Ctrl+Z / Ctrl+Y 正常工作，
// 不用自己维护一套 undo 栈（自己写的那套还得处理 IME、粘贴、拼写纠正）。
// 收起的会话输入框里被放回了文字：只展开这一个（renderer/composer-collapse.js reveal）。输入栏还没挂好收起控件时什么也不做。
function revealCollapsedComposer(inputBox) {
  try { inputBox?.closest?.('.floating-input-bar')?._composerCollapse?.reveal(); } catch { /* 展开失败不挡写字 */ }
}
function replaceContenteditableText(el, text) {
  if (!el) return;
  const next = String(text == null ? '' : text);
  // 输入框收起时程序把原文放回来（发送失败退回、撤回排队、恢复草稿等）：临时展开这一个，让人看得见；全局偏好不变。
  if (next) revealCollapsedComposer(el);
  let applied = false;
  try {
    el.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    // 大文本（历史召回、恢复未发送的长消息）逐行进 DOM 会卡几十秒，收成一个粘贴块。
    if (next && el.dataset.pasteChipsBound === '1' && pasteChips.shouldCollapseReplace(next)) {
      document.execCommand('delete');
      pasteChips.insertPasteChip(el, next, { document, window });
      applied = true;
    } else {
      applied = next
        ? document.execCommand('insertText', false, next)
        : document.execCommand('delete');
    }
  } catch {
    applied = false;
  }
  // 兜底比撤销栈重要得多：清空失败会让下一次回车把同一条消息再发一遍。
  const after = readContenteditablePlainText(el);
  const wrong = next === '' ? after !== '' : after.trim() !== next.trim();
  if (!applied || wrong) {
    el.textContent = next;
    el.classList.remove('fi-empty-line');
  }
}

// 在输入框末尾另起一段追加文字。只追加、不整框替换：已有的粘贴块保持原样（整框替换会先把它们
// 展开成原文再写回），撤销栈也保留。追加的内容本身够长时同样收成粘贴块。
function appendToContenteditable(el, text) {
  const incoming = String(text || '');
  if (!el || !incoming) return;
  const current = readContenteditablePlainText(el);
  const separator = current.trim() ? (current.endsWith('\n') ? '\n' : '\n\n') : '';
  el.focus();
  placeCaretAtContenteditableEnd(el);
  if (el.dataset.pasteChipsBound === '1' && pasteChips.shouldCollapsePaste(incoming)) {
    if (separator) document.execCommand('insertText', false, separator);
    pasteChips.insertPasteChip(el, incoming, { document, window });
    return;
  }
  if (!document.execCommand('insertText', false, separator + incoming)) {
    el.appendChild(document.createTextNode(separator + incoming));
    el.classList.remove('fi-empty-line');
  }
}

function placeCaretAtContenteditableEnd(el) {
  if (!el) return;
  try {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  } catch {}
}

// ↑ 是"召回上一条"还是"在多行里上移一行"，取决于光标是不是已经在最开头。
function isCaretAtContenteditableStart(el) {
  if (!el) return true;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return true;
  const caret = selection.getRangeAt(0);
  if (!selection.isCollapsed) return false;
  if (!el.contains(caret.startContainer)) return false;
  try {
    const before = document.createRange();
    before.selectNodeContents(el);
    before.setEnd(caret.startContainer, caret.startOffset);
    return before.toString().length === 0;
  } catch {
    return false;
  }
}

function attachNativeDraft(sessionId, inputBox) {
  if (!hasDurableDraft(sessions.get(sessionId))) return null;
  if (inputBox._nativeDraftController) return inputBox._nativeDraftController;
  const view = {
    onRestore(text) {
      // 防抖窗口内用户已有未刷盘输入时，跳过异步读盘回包覆写，防止吞字（修 #3324 / P0-1）。
      if (composerDraftDebouncer.hasPending(sessionId)) return;
      restoreComposerText(sessionId, inputBox, text);
      if (text) floatingInputDrafts.set(sessionId, text); else floatingInputDrafts.delete(sessionId);
      if (document.activeElement === inputBox) placeCaretAtContenteditableEnd(inputBox);
    },
    onStatus(error, state) {
      const prev = inputBox.dataset.draftState;
      const next = error ? 'failed' : state.recovering ? 'retrying' : state.saving ? 'saving' : 'saved';
      if (prev !== next) inputBox.dataset.draftState = next;
      if (!error && !state.recovering && prev !== 'failed' && prev !== 'retrying') return;
      // attach 可能发生在底栏组装前。挂好后从控制器读取最新状态，不重放旧快照。
      if (!inputBox.parentElement?.parentElement?.querySelector('.composer-rail')) return;
      require('./draft-status-note').paintDraftNote({ document, inputBox, error, ...state,
        retry: () => inputBox._nativeDraftController?.retry(),
        getText: () => pasteChips.expandPasteMarkers(readContenteditableRawText(inputBox)),
        copy: text => clipboard.writeText(text) });
    },
  };
  let controller = nativeDraftControllers.get(sessionId);
  if (controller) controller.attach(view);
  else {
    controller = require('./native-draft-controller').createNativeDraftController({
      sessionId, initialText: readContenteditablePlainText(inputBox),
      debounceMs: 350,
      invoke: (channel, request) => ipcRenderer.invoke(channel, request), ...view,
    });
    nativeDraftControllers.set(sessionId, controller);
  }
  inputBox._nativeDraftController = controller;
  return controller;
}

// 把草稿放回输入框。框里已经是这份内容就不动（别把粘贴块冲成原文、也别挪光标）；
// 草稿与上次记下的原始内容一致时按原样还原粘贴块。
function restoreComposerText(sessionId, inputBox, text) {
  if (readContenteditablePlainText(inputBox) === text) return;
  const raw = rawComposerDrafts.get(sessionId);
  let skill = null;
  try { skill = require('./composer-codeagent-skills').loadSkillDraft(localStorage, sessionId, text, sessions.get(sessionId)); }
  catch (error) { console.warn('[skill-draft] read failed:', error.message); } // 提示盘点 T01：读不到用户无可操作，只记日志
  // 没有原始记录（例如重启后）且草稿够大时，整段收成一个块，别把几千行铺回 DOM。
  let value = raw && raw.text === text ? raw.raw : text;
  if (skill) value = value.slice(('/' + skill.name).length).replace(/^ /, '');
  pasteChips.renderComposerValue(inputBox, value, { document });
  if (skill) require('./composer-codeagent-skills').insertSkillTag(inputBox, skill, { document, window, session: sessions.get(sessionId), focus: false,
    onChange: () => { saveFloatingInputDraft(sessionId, inputBox); inputBox.dispatchEvent(new Event('input', { bubbles: true })); } });
}

// 用户点停止时撤回的排队原文（结构化 Claude，nativeRuntime.returnedToInput）：按顺序拼回输入框并提示一句；
// 输入框里正在写的内容不覆盖、接在后面；同一次停止只放回一次（renderer/stop-returned-text.js）。
const stopReturnedSeen = new Map();
function restoreStopReturnedText(sessionId, oldRuntime, nextRuntime) {
  const stopText = require('./stop-returned-text');
  const picked = stopText.pickStopReturned(oldRuntime, nextRuntime);
  if (!picked || !stopText.claimOnce(stopReturnedSeen, sessionId, picked.key)) return;
  const live = [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === sessionId)?.querySelector('.floating-input-box') || null;
  const existing = live ? readContenteditablePlainText(live) : (floatingInputDrafts.get(sessionId) || '');
  const merged = stopText.mergeComposerText(existing, picked.text);
  if (live) { replaceContenteditableText(live, merged); saveFloatingInputDraft(sessionId, live); }
  else floatingInputDrafts.set(sessionId, merged);
  showToast(`已停止，排队的 ${picked.count} 条话放回输入框了`, 'info', { sessionId });
}

// 发送遇上暂时状态时排队、就绪后自动发（renderer/composer-deferred-send.js，提示盘点 S09/S11/S22/S23/S28/S41）。
function liveFloatingBar(sessionId) {
  return [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === sessionId && bar.isConnected) || null;
}
const DEFERRED_RETURNED_PREFIX = 'hub.deferred-returned.v1:';
// 排队的原文交回：输入栏在页面上就放进输入框（带技能标签的照原样恢复）；会话还在但输入栏不在（休眠、切走），
//   写进内存草稿并落 localStorage，下次挂输入栏时放回；会话已删，弹带「复制原文」的常驻卡（审查 r2 P1-1）。
function restoreDeferredText(sessionId, text, _why, skill = null) {
  const session = sessions.get(sessionId);
  if (!session) {
    require('./composer-deferred-send').showLostTextNotice({ document, text, copy: value => clipboard.writeText(value) });
    return;
  }
  const live = liveFloatingBar(sessionId)?.querySelector('.floating-input-box') || null;
  // 只有用户亲手点「取消」时才把光标放回这个输入框；后台交回（休眠、发送失败）不抢焦点。
  const focusBack = () => { if (_why === 'cancelled' && activeSessionId === sessionId) live.focus(); };
  if (live && skill) {
    require('./composer-codeagent-input').restoreRecoveredPrompt(live, { text, skill }, { document, window, session, onChange: () => saveFloatingInputDraft(sessionId, live) });
    focusBack();
    return;
  }
  const existing = live ? readContenteditablePlainText(live) : (floatingInputDrafts.get(sessionId) || '');
  const merged = require('./stop-returned-text').mergeComposerText(existing, text);
  if (live) { pasteChips.renderComposerValue(live, merged, { document }); saveFloatingInputDraft(sessionId, live); focusBack(); return; }
  // 不写内存草稿：休眠后重开时原生草稿控制器会拿内存稿和库里的空稿比对，判成冲突锁死草稿（审查 r3 P0-2）。
  //   只落 localStorage，挂输入栏时由 reclaimDeferredText 经 saveFloatingInputDraft 正常存进草稿库。
  try {
    const kept = localStorage.getItem(DEFERRED_RETURNED_PREFIX + sessionId) || '';
    localStorage.setItem(DEFERRED_RETURNED_PREFIX + sessionId, require('./stop-returned-text').mergeComposerText(kept, text));
  } catch (error) { console.warn('[deferred-send] keep returned text failed:', error.message); }
}
// 输入栏挂上时：上次排队没来得及发的（界面重新载入、Hub 重启）和交回给不在页面上的会话的原文，放回输入框；已在框里的不重复放。
function reclaimDeferredText(sessionId, inputBox) {
  const pieces = [];
  if (!_deferredSendQueue || !_deferredSendQueue.has(sessionId)) {
    const queued = require('./composer-deferred-send').takeStoredDeferred(localStorage, sessionId);
    if (queued) pieces.push({ text: queued.text, skill: queued.skill || null, reload: queued.state === 'sending' ? 'uncertain' : 'queued' });
  }
  try {
    const returned = localStorage.getItem(DEFERRED_RETURNED_PREFIX + sessionId);
    if (returned) { localStorage.removeItem(DEFERRED_RETURNED_PREFIX + sessionId); pieces.push({ text: returned, skill: null }); }
  } catch (error) { console.warn('[deferred-send] read returned text failed:', error.message); }
  // 挂输入栏时放回原文：不走 replaceContenteditableText（它会 focus），不抢用户正在别处打字的焦点（审查 r2 复核 P2）。
  let reloaded = '';
  for (const piece of pieces) {
    const current = readContenteditablePlainText(inputBox);
    if (current.includes(piece.text)) { saveFloatingInputDraft(sessionId, inputBox); continue; }
    if (piece.skill) require('./composer-codeagent-input').restoreRecoveredPrompt(inputBox, { text: piece.text, skill: piece.skill }, { document, window, session: sessions.get(sessionId), onChange: () => saveFloatingInputDraft(sessionId, inputBox) });
    else { pasteChips.renderComposerValue(inputBox, require('./stop-returned-text').mergeComposerText(current, piece.text), { document }); saveFloatingInputDraft(sessionId, inputBox); }
    if (piece.reload === 'uncertain' || (piece.reload && !reloaded)) reloaded = piece.reload;
  }
  if (pieces.length) revealCollapsedComposer(inputBox);
  if (reloaded === 'uncertain') showToast('上次排队的这条可能已经发出，原文放回了输入框，请核对后再发', 'info', { sessionId });
  else if (reloaded) showToast('上次排队的消息还没发出，原文已放回输入框', 'info', { sessionId });
}
// 排队的这条到点了：输入栏在页面上就交回它的发送闭环；不在页面上（切到别的会话）的普通消息直接提交，
//   终端命令要开真实终端，等回到这个会话再执行。
function fireDeferredSend(sessionId, text, mode, skill = null, reason = '', attempt = null) {
  const bar = liveFloatingBar(sessionId);
  if (bar?._deferredFire) { bar._deferredFire(text, mode, skill, reason, attempt); return true; }
  if (mode === 'terminal-command') return false;
  const queue = deferredSendQueue();
  const giveBack = message => { if (!queue.settle(sessionId, attempt)) return; restoreDeferredText(sessionId, text, 'failed', skill); showToast(message, 'error', { sessionId }); };
  // 切走时直发：结构化会话带上来源视图（卡片），与输入框发的一致（审查 r3 P2-2）。
  const viewOrigin = sessions.get(sessionId)?.channelPrimary === 'structured' ? { viewOrigin: 'card' } : {};
  ipcRenderer.invoke('session:send-prompt', { sessionId, text, clientSubmissionId: require('node:crypto').randomUUID(), memoryIndex: true, fromComposer: true,
    ...(skill ? { codeagentSkill: skill } : {}), ...viewOrigin }).then(result => {
    const reason = require('./composer-deferred-send').reasonFromResult(result);
    if (reason) { queue.enqueue({ sessionId, text, reason, attempt }); return; }
    if (result?.ok || result?.unconfirmed) { queue.settle(sessionId, attempt); return; }
    giveBack(`排队的消息没发出：${result?.message || result?.error || '发送失败'}。原文已放回这个会话的输入框`);
  }, error => giveBack(`排队的消息没发出：${error.message}。原文已放回这个会话的输入框`));
  return true;
}
let _deferredSendQueue = null;
function deferredSendQueue() {
  if (!_deferredSendQueue) _deferredSendQueue = require('./composer-deferred-send').createDeferredSendQueue({
    document,
    getSession: id => sessions.get(id),
    findInputBox: id => liveFloatingBar(id)?.querySelector('.floating-input-box') || null,
    restoreText: restoreDeferredText,
    storage: localStorage,
    notify: (message, type, sessionId) => showToast(message, type, sessionId ? { sessionId } : undefined),
    openBackstage: async id => { if (activeSessionId !== id) await selectSession(id); await openMainBackstage(id); },
  });
  return _deferredSendQueue;
}

const composerDraftDebouncer = require('./composer-draft-debounce').createComposerDraftDebouncer({
  delayMs: 350,
  save: (sid, box) => {
    if (!sid || !box || box.isConnected === false) return;
    if (box.getClientRects && !box.getClientRects().length) return;
    // 防抖窗口已在此合并 350ms，此处直接即时写入控制器避免二次防抖叠加到 700ms。
    saveFloatingInputDraft(sid, box, { immediate: true });
  },
});

function flushAllComposerDraftsNow() {
  composerDraftDebouncer.flushAll();
  for (const controller of nativeDraftControllers.values()) {
    try { controller.flushNow?.(); } catch {}
  }
}

function flushAllComposerDraftsAsync(timeoutMs = 800) {
  composerDraftDebouncer.flushAll();
  const controllers = [...nativeDraftControllers.values()];
  if (!controllers.length) return null;
  const all = Promise.allSettled(controllers.map(controller => controller.flush()));
  if (!(timeoutMs > 0)) return all;
  return new Promise(resolve => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(finish, timeoutMs);
    all.then(finish, finish);
  });
}

window.__hubFlushComposerDrafts = flushAllComposerDraftsNow;

window.addEventListener('beforeunload', () => {
  flushAllComposerDraftsNow();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushAllComposerDraftsNow();
});

function saveFloatingInputDraft(sessionId, inputBox, { immediate = false } = {}) {
  if (!sessionId || !inputBox) return;
  if (typeof composerDraftDebouncer !== 'undefined') composerDraftDebouncer.cancel(sessionId);
  const raw = readContenteditableRawText(inputBox);
  const text = pasteChips.expandPasteMarkers(raw);
  try { require('./composer-codeagent-skills').saveSkillDraft(localStorage, sessionId, inputBox, text, sessions.get(sessionId)); }
  catch (error) { showToast('技能草稿保存失败：' + error.message, 'error'); }
  if (pasteChips.hasPasteMarkers(raw)) rawComposerDrafts.set(sessionId, { raw, text });
  else rawComposerDrafts.delete(sessionId);
  if (text) floatingInputDrafts.set(sessionId, text);
  else floatingInputDrafts.delete(sessionId);
  // 倒计时中在这个会话的输入框打字：自动续跑改回只提醒（W5 审查 r1 P0-4）。
  if (text && typeof cancelAutoResumeForTyping === 'function') cancelAutoResumeForTyping(sessionId);
  // 休眠会话同样落盘：主进程草稿库按会话 id 存，不要求会话在线（core/agent-runtime-mode.draftStoreAccepts）。
  attachNativeDraft(sessionId, inputBox)?.change(text, { immediate });
}

function clearFloatingInputDraft(sessionId) {
  if (sessionId && typeof composerDraftDebouncer !== 'undefined') composerDraftDebouncer.cancel(sessionId);
  if (sessionId) {
    try { require('./composer-codeagent-skills').clearSkillDraft(localStorage, sessionId); }
    catch (error) { console.warn('[skill-draft] clear failed:', error.message); } // 提示盘点 T04：后台清理失败用户无事可做，只记日志
  }
  if (sessionId) floatingInputDrafts.delete(sessionId);
  if (sessionId) rawComposerDrafts.delete(sessionId);
  nativeDraftControllers.get(sessionId)?.change('', { immediate: true });
  if (sessionId && (isNativeSession(sessions.get(sessionId)) || isPtyAgentSession(sessions.get(sessionId)))) {
    try { localStorage.removeItem('codex-native-draft:'+sessionId); }
    catch(error){console.warn('[codex-draft] clear failed:',error.message);}
  }
  if (sessionId) {
    try { localStorage.removeItem('hub.claude-native.draft.v1:' + sessionId); }
    catch (error) { console.warn('[draft] clear failed:', error.message); } // 提示盘点 T04
  }
}

function getTerminalViewport(cached) {
  return cached && cached.container ? cached.container.querySelector('.xterm-viewport') : null;
}

function isTerminalViewportAtBottom(cached, epsilon = CODEX_BOTTOM_LOCK_EPSILON) {
  const vp = getTerminalViewport(cached);
  if (!vp) return true;
  return (vp.scrollHeight - vp.scrollTop - vp.clientHeight) <= epsilon;
}

function shouldAutoPinCodexTerminal(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached || !cached.opened) return false;
  if (!cached.container || !cached.container.offsetWidth) return false;
  if (cached._codexUserScrollIntentUntil && performance.now() < cached._codexUserScrollIntentUntil && cached._codexFollowBottom === false) return false;
  return cached._codexFollowBottom !== false;
}

function pinTerminalViewportToBottom(cached) {
  if (!cached || !cached.terminal) return;
  cached._codexProgrammaticScrollUntil = performance.now() + CODEX_PROGRAMMATIC_SCROLL_SUPPRESS_MS;
  try { cached.terminal.scrollToBottom(); } catch {}
  const vp = getTerminalViewport(cached);
  if (vp) vp.scrollTop = vp.scrollHeight;
}

function scheduleCodexBottomPin(sessionId, cached) {
  if (!shouldAutoPinCodexTerminal(sessionId, cached)) return;
  if (cached._codexBottomPinRaf) return;
  pinTerminalViewportToBottom(cached);
  cached._codexBottomPinRaf = requestAnimationFrame(() => {
    cached._codexBottomPinRaf = 0;
    if (shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
  });
}

function updateCodexFollowBottomFromUserScroll(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  requestAnimationFrame(() => {
    const now = performance.now();
    // This helper is only scheduled from a real wheel gesture. User intent
    // must win even if an automatic pin happened in the preceding 120 ms;
    // otherwise a streaming Codex TUI can keep the suppression window alive
    // and make upward scrolling feel as if it hits an invisible wall.
    if (!cached._codexUserScrollIntentUntil || now > cached._codexUserScrollIntentUntil) return;
    // The compositor may not have applied an upward wheel yet. A stale
    // bottom position must not reattach a reader during snapshot replay.
    cached._codexFollowBottom = cached._codexUserScrollCanAttach !== false && isTerminalViewportAtBottom(cached);
  });
}

function markCodexUserScrollIntent(sessionId, cached, opts = {}) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  cached._codexUserScrollIntentUntil = performance.now() + CODEX_SCROLL_INTENT_MS;
  cached._codexUserScrollCanAttach = opts.detachFromBottom !== true;
  if (opts.detachFromBottom) cached._codexFollowBottom = false;
  if (opts.attachToBottom) cached._codexFollowBottom = true;
}

function setupCodexViewportScrollTracker(sessionId, cached) {
  const session = sessions.get(sessionId);
  if (!session || !(isNativeAgent(session) || isCodexKind(session.kind)) || !cached) return;
  const vp = getTerminalViewport(cached);
  if (!vp || cached._codexTrackedViewport === vp) return;
  if (cached._codexTrackedViewport && cached._codexViewportScrollHandler) {
    try { cached._codexTrackedViewport.removeEventListener('scroll', cached._codexViewportScrollHandler); } catch {}
  }
  cached._codexTrackedViewport = vp;
  cached._codexViewportScrollHandler = () => {
    const now = performance.now();
    if (!cached._codexUserScrollIntentUntil || now > cached._codexUserScrollIntentUntil) return;
    // A pointer-down followed by a viewport scroll is a real scrollbar drag.
    // Do not discard it merely because a streaming write just performed an
    // automatic scrollToBottom. The user's resulting viewport position is the
    // source of truth; subsequent writes stay detached until they return to
    // the bottom or explicitly click the sidebar item again.
    cached._codexFollowBottom = cached._codexUserScrollCanAttach !== false && isTerminalViewportAtBottom(cached);
  };
  vp.addEventListener('scroll', cached._codexViewportScrollHandler, { passive: true });
}

function fitAndResizeTerminal(sessionId, cached, opts = {}) {
  if (!sessionId || !cached || !cached.opened || !cached.container) return false;
  // The primary terminal can have nonzero geometry behind the opaque card
  // overlay. Geometry alone is not evidence that the user opened backstage.
  if (cached.container.closest('.terminal-panel') === terminalPanelEl && primaryTerminalDormant()) return false;
  const rect = cached.container.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4 || !cached.container.offsetWidth) return false;
  // 之前只有 Codex 会话在 fit 之后回到底部（shouldAutoPinCodexTerminal 里就写死了
  // isCodexKind），而 showTerminal 的 pinOnShow 又恰好把 Codex 排除掉 —— 两条置底路径
  // 互补但都不覆盖"Claude 会话被 resize"。结果是：只要终端行数变过，xterm 重排后
  // 视口可能停在旧位置，正文上方留一大片空白，而且再也不会自己回正。
  // 这里补上与 CLI 无关的通用规则：fit 之前贴着底的终端，fit 之后必须还贴着底。
  const wasAtBottom = isTerminalViewportAtBottom(cached);
  const pinAfterFit = shouldAutoPinCodexTerminal(sessionId, cached);
  const boxSig = [
    Math.round(rect.width),
    Math.round(rect.height),
    cached.terminal.options.fontSize,
    currentZoom,
  ].join('x');
  if (!opts.force && cached._lastFitBoxSig === boxSig) return false;
  cached._lastFitBoxSig = boxSig;
  try { cached.fitAddon.fit(); } catch (_) { return false; }
  // 注意：这里曾试过对 PTY resize 做防抖（拖窗口时 rAF 节流后仍是每秒 ~60 次
  // terminal-resize，每次都让 TUI 收到 SIGWINCH 并 \x1b[2J 清屏重画）。改动已回退——
  // Windows 上无法用合成 TUI 验证：经 .cmd 包一层的 node 子进程收不到 PTY 的
  // SIGWINCH，process.stdout.on('resize') 从不触发，对照组和实验组读数都是 0。
  // 未经验证就上防抖的风险是吞掉收尾那次 resize，让 CLI 永久停在错误宽度，
  // 比现状更糟。要动这里必须先有能真正接收 SIGWINCH 的验证手段。
  const resizeSig = `${cached.terminal.cols}x${cached.terminal.rows}`;
  const forcePtyResize = opts.forcePtyResize === true;
  // A newly created xterm is empty while its main-process snapshot is being
  // replayed. Sending PTY resizes during that window makes a full-screen CLI
  // redraw concurrently with the old ANSI stream; the two streams can be
  // interleaved/deduplicated into a half frame or a completely blank surface.
  // Fit the local xterm now, but defer the live PTY resize until hydration has
  // reached its exact sequence barrier. hydrateTerminalFromSnapshot then sends
  // one forced final-size resize so Codex/Kimi/Claude paints a fresh frame.
  if (cached._hydrating && !forcePtyResize) {
    cached._deferredResizeSig = resizeSig;
  } else if (forcePtyResize || cached._lastResizeSig !== resizeSig) {
    cached._lastResizeSig = resizeSig;
    cached._deferredResizeSig = null;
    // Full-screen CLIs repaint after SIGWINCH. Mark renderer-originated resize
    // output so the activity monitor does not mistake that repaint for a new
    // AI turn (for example when a multiline floating draft changes height).
    cached._lastPtyResizeAt = Date.now();
    ipcRenderer.send('terminal-resize', {
      sessionId,
      cols: cached.terminal.cols,
      rows: cached.terminal.rows,
      force: forcePtyResize,
    });
  }
  if (cached._minimap) cached._minimap.invalidate();
  if (pinAfterFit) scheduleCodexBottomPin(sessionId, cached);
  else if (wasAtBottom && !(isNativeAgent(sessions.get(sessionId)) || isCodexKind(sessions.get(sessionId)?.kind))) {
    // xterm 的 reflow 在下一帧才落定，隔一帧再贴一次才稳。
    pinTerminalViewportToBottom(cached);
    requestAnimationFrame(() => {
      if (cached.opened && cached.container && cached.container.offsetWidth) {
        pinTerminalViewportToBottom(cached);
      }
    });
  }
  return true;
}

function scheduleFitAndResizeTerminal(sessionId, cached, opts = {}) {
  if (!sessionId || !cached) return;
  if (cached._fitRaf) cancelAnimationFrame(cached._fitRaf);
  cached._fitRaf = requestAnimationFrame(() => {
    cached._fitRaf = 0;
    fitAndResizeTerminal(sessionId, cached, opts);
  });
}

function refreshTerminalRendererSurface(cached) {
  if (!cached || !cached.opened || !cached.terminal) return false;
  const lastRow = Math.max(0, Number(cached.terminal.rows || 1) - 1);
  try {
    // Moving a cached xterm through display:none or into a new parent does not
    // necessarily resize it. In that case FitAddon is a no-op and Canvas/WebGL
    // keeps the old (or partially evicted) frame. Force a complete repaint so
    // a restored PTY cannot come back as a black surface with scattered glyphs.
    cached.terminal.refresh(0, lastRow);
    cached._surfaceRefreshCount = (cached._surfaceRefreshCount || 0) + 1;
    return true;
  } catch (_) {
    return false;
  }
}

// A cached xterm can keep a complete logical buffer while Chromium discards
// its Canvas/WebGL pixels after card view, display:none, DOM re-parenting, or a
// resumed session being opened behind another surface. FitAddon only renders
// when geometry changes, so an unchanged grid can remain black forever.
// Recover on two visible animation frames: the first restores geometry and
// paints, the second covers delayed layout/compositor attachment.
function scheduleVisibleTerminalRecovery(sessionId, cached, opts = {}) {
  if (!sessionId || !cached) return;
  if (cached._surfaceRecoveryRaf) cancelAnimationFrame(cached._surfaceRecoveryRaf);
  const recover = (secondPass = false) => {
    cached._surfaceRecoveryRaf = 0;
    if (terminalCache.get(sessionId) !== cached || !cached.opened || !cached.container) return;
    if (!cached.container.isConnected) return;
    if (cached.container.closest('.terminal-panel') === terminalPanelEl && primaryTerminalDormant()) return;
    if (!cached.container.offsetWidth || !cached.container.offsetHeight) {
      if (!secondPass) {
        cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(true));
      }
      return;
    }
    const forcePtyResize = cached._hydrated && cached._needsPtyRedraw;
    if (fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize }) && forcePtyResize) cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    if (opts.pinBottom) {
      try { cached.terminal.scrollToBottom(); } catch {}
      const viewport = getTerminalViewport(cached);
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    }
    if (!secondPass) {
      cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(true));
    }
  };
  cached._surfaceRecoveryRaf = requestAnimationFrame(() => recover(false));
}

// --- DOM refs ---
const sessionListEl = document.getElementById('session-list');
const terminalPanelEl = document.getElementById('terminal-panel');
const emptyStateEl = document.getElementById('empty-state');
const operationsReviewModalEl = document.getElementById('operations-review-modal');

// The review cockpit is a viewport-level modal, not terminal content. Keep it
// outside #terminal-panel so fullscreen previews can hide the source surface
// without also hiding the modal or letting its shortcuts fall through.
if (operationsReviewModalEl && operationsReviewModalEl.parentElement === terminalPanelEl) {
  document.body.appendChild(operationsReviewModalEl);
}


// Spec 2 preserve helper — both showTerminal AND session-closed handler clear
// terminalPanelEl.innerHTML, which would obliterate spec 1/2 elements (view-toggle,
// notification toggle, msg-overlay) declared statically in index.html. Without preserve they vanish forever
// after the first session close → no card view + no view toggle button.
function preserveAndClearTerminalPanel() {
  const preserved = [
    document.getElementById('session-progress-strip'),
    document.getElementById('msg-overlay'),
    document.getElementById('card-session-status'),
    document.getElementById('card-question-nav'),
    document.getElementById('completion-notification-toggle'),
    document.getElementById('card-multi-select-bar'),
  ].filter(Boolean);
  terminalPanelEl.innerHTML = '';
  // Detached composers no longer own the replacement panel's layout.
  terminalPanelEl.style.setProperty('--fi-bar-h', '0px');
  terminalPanelEl.style.setProperty('--term-header-h', '0px');
  preserved.forEach(el => terminalPanelEl.appendChild(el));
  scheduleDetachedInputLift();
}
const btnNew = document.getElementById('btn-new');
const menuEl = document.getElementById('new-session-menu');
const wrapperEl = document.getElementById('new-session-wrapper');
const btnHome = document.getElementById('btn-home');
const btnResearch = document.getElementById('btn-research');
const contextMenuEl = document.getElementById('context-menu');
const termCtxMenuEl = document.getElementById('terminal-context-menu');
const appContainerEl = document.getElementById('app-container');
// btn-collapse-sidebar 已删除 (v0.8.4) — 用 Ctrl+B 折叠;展开按钮 btn-expand-sidebar 在折叠态仍提供
const btnExpandEl = document.getElementById('btn-expand-sidebar');

const modelUi = createModelUiController({
  document,
  ipcRenderer,
  sessions,
  terminalPanelEl,
  getActiveSessionId: () => activeSessionId,
  escapeHtml,
  refreshModelCatalog: (kind, session) => window.WorkspaceController.loadModelCatalog(kind, {
    codexProfile: session && session.codexProfile,
    claudeProfile: session && session.claudeProfile,
    claudeProfileLabel: session && session.claudeProfileLabel,
    claudeConfigDir: session && session.claudeConfigDir,
  }),
  getTerminalScreenText: sessionId => terminalActivityMonitor.extractLiveScreenLines(sessionId).join('\n'),
  isLiveTerminal: (id, terminal) => terminalCache.get(id)?.terminal === terminal && !terminalCache.get(id)._replayingSnapshot,
  openCommandScreen: sessionId => require('./command-screen').openCommandScreen(ipcRenderer, sessionId),
  isSessionBusy: session => sessionRuntimeIsActive(session),
  schedulePersist,
  // 头部徽章 T2 删了，模型名只剩 composer 底栏那个 chip。模型切换的每一步
  // （发起 / 确认 / 超时回滚）都要让它重画一次，否则会停在切换前的名字上。
  repaintActiveComposer: () => updateFloatingBarState(),
  // 模型下拉里「打开后台手动选」：切到这个会话的终端（同 session-notice 的 open-backstage 按钮）。
  openBackstage: async sessionId => {
    if (!sessions.has(sessionId)) throw new Error('会话已关闭');
    await selectSession(sessionId, { splitBypass: true });
    await openMainBackstage(sessionId);
  },
});
const attachModelPickerHandler = modelUi.attachModelPickerHandler;
const updateActiveModelChip = modelUi.updateActiveModelChip;

// Font size — shared across all terminals, persisted
const FONT_SIZE_KEY = 'claude-hub-font-size';
const FONT_SIZE_MIN = 10;
const FONT_SIZE_MAX = 28;
let displayPresets = null;
// 本地存储写满或只读时 setItem 会抛错。这些设置启动时就会写一次，写不进去只影响下次启动，不能让整个界面脚本停下。
function saveLocalSetting(key, value) {
  try { localStorage.setItem(key, value); }
  catch (error) { console.warn('[local-setting] 没存下，本次运行仍然生效：', key, error?.message); }
}
let currentFontSize = parseInt(localStorage.getItem(FONT_SIZE_KEY), 10);
if (!currentFontSize || isNaN(currentFontSize)) currentFontSize = 16;
let currentTerminalFontSize = currentFontSize;

function setFontSize(size) {
  size = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, size));
  if (size === currentFontSize) return;
  currentFontSize = size;
  if (!displayPresets || displayPresets.mode === 'desktop') saveLocalSetting(FONT_SIZE_KEY, String(size));
  displayPresets?.record('fontSize',size);
  // 2026-05-09 主区 zoom 联动：卡片视图 / 启动器 / AI 群聊 fullscreen 等通过 CSS calc(... * --main-zoom) 跟随
  // 写到 :root（documentElement），让 AI 群聊（#meeting-room-panel，#terminal-panel 的兄弟节点）也能继承
  document.documentElement.style.setProperty('--main-zoom', (size / 16).toFixed(3));
}

function setTerminalFontSize(size) {
  size = Math.max(FONT_SIZE_MIN, Math.min(FONT_SIZE_MAX, size));
  currentTerminalFontSize = size;
  displayPresets?.record('terminalFontSize',size);
  for (const [sid, c] of terminalCache) {
    c.terminal.options.fontSize = size;
    if (c.opened) {
      scheduleFitAndResizeTerminal(sid, c, { force: true });
    }
  }
}

// 启动时初始化 --main-zoom（首次 setFontSize 才设变量，启动时手动设一次到 :root）
document.documentElement.style.setProperty('--main-zoom', (currentFontSize / 16).toFixed(3));

// --- Global UI zoom (Electron webFrame) ---
// Scales the entire renderer: sidebar, buttons, xterm cells, modals. Used
// mainly to bump everything up for dense displays vs. shrink for
// desktop. Distinct from setFontSize, which only touches the xterm font.
// 2026-12-08：按百分比缩放（90%–125%，每档 5%，renderer/display-presets.js），取代按 Electron 缩放级别
// 每档约 1.2 倍的旧做法；旧键 claude-hub-zoom-level 里的级别首次启动时换算成最接近的百分比。
const ZOOM_PERCENT_KEY = 'claude-hub-zoom-percent';
const ZOOM_LEGACY_KEY = 'claude-hub-zoom-level';
const { normalizeZoomPercent, zoomLevelToPercent, ZOOM_PERCENT_STEP } = require('./display-presets');
let currentZoom = (() => {
  const saved = localStorage.getItem(ZOOM_PERCENT_KEY);
  if (saved !== null && Number.isFinite(Number(saved))) return normalizeZoomPercent(saved);
  const legacy = parseInt(localStorage.getItem(ZOOM_LEGACY_KEY), 10);
  return isNaN(legacy) ? 100 : zoomLevelToPercent(legacy);
})();

function applyZoom(percent) {
  percent = normalizeZoomPercent(percent);
  currentZoom = percent;
  webFrame.setZoomFactor(percent / 100);
  if (!displayPresets || displayPresets.mode === 'desktop') saveLocalSetting(ZOOM_PERCENT_KEY, String(percent));
  displayPresets?.record('zoomPercent',percent);
  // Re-fit the active xterm so terminal cols/rows match the new render size.
  const active = activeSessionId && terminalCache.get(activeSessionId);
  if (active && active.opened) {
    scheduleFitAndResizeTerminal(activeSessionId, active, { force: true });
  }
}

// Restore persisted zoom on boot.
applyZoom(currentZoom);

displayPresets = require('./display-presets').createDisplayPresets({
  document,storage:localStorage,fontSize:currentFontSize,zoomPercent:currentZoom,
  applyFont:setFontSize,applyTerminalFont:setTerminalFontSize,applyZoom,
  onLayoutChange:()=>{
    for (const [sid,c] of terminalCache) if (c.opened) scheduleFitAndResizeTerminal(sid,c,{force:true});
  },
});
displayPresets.init();
// 设置 →「字体与大小」（2026-12-08）：界面大小 / 标题字号与上面的显示参数同一份数据；界面字体启动时就套上。
window.__hubAppearance = require('./appearance-settings').mountAppearanceSettings({ document, storage: localStorage, displayPresets, tr: require('../core/i18n').t });
// 卡片宽度（2026-12-04）：「⋯ 更多操作」里 标准 / 宽 / 铺满，记在本机；标准档布局不变。
require('./card-width').createCardWidthControl({ document, storage: localStorage });

// 会话栏右边界可拖（2026-12-01）：宽度和「显示参数 → 会话栏宽」是同一个值，按电脑 / 手机分别记住；双击恢复默认。
function refitOpenTerminals() {
  for (const [sid,c] of terminalCache) if (c.opened) scheduleFitAndResizeTerminal(sid,c,{force:true});
}
{
  const sidebarEl = document.getElementById('session-sidebar');
  require('./edge-resize').attachEdgeResizer({
    document, window, panel: sidebarEl, edge: 'right', label: '会话栏',
    min: 152, max: () => Math.max(152, Math.min(560, require('./display-presets').sessionRoom(document) - require('./display-presets').MAIN_MIN_WIDTH)),
    getWidth: () => sidebarEl.getBoundingClientRect().width,
    preview: (w) => document.documentElement.style.setProperty('--display-session-width', `${w}px`),
    commit: (w) => { displayPresets.record('sessionWidth', w); refitOpenTerminals(); },
    // 恢复默认：电脑模式交回主题的响应式默认宽，手机模式回到手机预设的宽度。
    reset: () => { displayPresets.record('sessionWidth', displayPresets.mode === 'phone' ? require('./display-presets').PHONE.sessionWidth : null); refitOpenTerminals(); },
  });
}

// --- Global Memo Panel ---
const memoPanel = createMemoPanel({
  baseDir: __dirname,
  clipboard,
  document,
  getActiveSessionId: getFocusedSessionId,
  getActiveTerminal: () => terminalCache.get(getFocusedSessionId()),
  localStorage,
  scheduleRefit: scheduleFitAndResizeTerminal,
});
memoPanel.init();
// --- Helpers ---
// 侧栏统一按活动距今显示；不影响历史正文与其他面板的绝对时间。
function formatTime(ts) {
  if (!Number.isFinite(Number(ts)) || Number(ts) <= 0) return '—';
  const diff = Date.now() - ts;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}分钟前`;
  if (diff < 24 * 3600000) return `${Math.floor(diff / 3600000)}小时前`;
  return `${Math.floor(diff / 86400000)}天前`;
}

function escapeHtml(text) {
  // 同时转义引号：结果会被拼进 HTML 属性（title/data-path 等），DOM 序列化不转引号会让属性被注入。
  if (text == null) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeMarkdownPathBreaks(text) {
  if (typeof window !== 'undefined' && typeof window.normalizeWrappedPathBreaks === 'function') {
    return window.normalizeWrappedPathBreaks(text);
  }
  return String(text || '');
}

const { createSessionListRenderer } = require('./session-list-renderer.js');
let renderAccountSnapshot = null;
let lastSidebarAccountKey = null;
function accountSnapshotForRender() {
  if (!renderAccountSnapshot) {
    renderAccountSnapshot = accountUsageController.getSnapshot();
    queueMicrotask(() => { renderAccountSnapshot = null; });
  }
  return renderAccountSnapshot;
}
const meetingUnread = require('./meeting-unread.js');
let initialSidebarBootDone = false;
const sidebarFoldersController = require('./sidebar-folders').createSidebarFoldersController({
  document, ipcRenderer, storage: localStorage, onChange: () => scheduleSessionListRender(),
});
const initialSidebarFoldersReady = sidebarFoldersController.refresh();
window.__hubSidebarFolders = sidebarFoldersController;   // archive view in global search groups by original folder
window.addEventListener('focus', () => { void sidebarFoldersController.refresh(); });
// 低开销模式（2026-11-23 P1）：状态条「省」徽章、内存面板顶部横条、设置「常用」、终端（L5）、后台刷新（L6）共用一份状态。
const lowOverheadUi = require('./low-overhead-ui');
const lowOverheadStore = lowOverheadUi.createLowOverheadStore({
  invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
  subscribe: fn => ipcRenderer.on('low-overhead:changed', (_event, payload) => fn(payload)),
});
const lowOverheadTerminalTuner = lowOverheadUi.createTerminalTuner({ getTierPolicy: () => lowOverheadStore.tierPolicy() });
window.__hubLowOverhead = lowOverheadStore;
// 会话侧栏 A 版只在公司版外壳里开（非公司版、单测仍是原侧栏）。
const sidebarV3On = require('../core/distribution').target === 'company';
// 手动归档（2026-11-28）：默认不自动归档；侧栏底部「一键归档」按时长和准则归。
const sidebarArchiveController = require('./sidebar-archive').createSidebarArchiveController({
  document, ipcRenderer, storage: localStorage, onChange: () => scheduleSessionListRender(),
});
const initialSidebarArchiveReady = sidebarArchiveController.refresh();
window.__hubSidebarArchive = sidebarArchiveController;
// 会话栏 S2「单行极简 + 悬停展开」（2026-12-09 用户选定）：默认开；本机偏好 hubSidebarS2=off 可回到原样。
const sidebarS2On = require('./sidebar-s2.js').isEnabled(localStorage);
if (sidebarS2On) document.documentElement.dataset.sidebarS2 = '1';
let sidebarS2Team = null;
let sidebarBatch = null;   // 多选后的批量删除 / 归档与底部操作条（renderer/sidebar-batch-actions.js，Issue #89）
const sessionListRenderer = createSessionListRenderer({
  sidebarS2: sidebarS2On,
  onMultiChange: ids => sidebarBatch?.update(ids),
  onMultiSync: ids => sidebarBatch?.update(ids),
  isMultiBusy: () => !!sidebarBatch?.isBusy(),
  openMultiMenu: (ids, x, y, clear) => sidebarS2Team?.openMultiMenu(ids, x, y, clear),
  sidebarFolders: sidebarFoldersController,
  sidebarArchive: sidebarArchiveController,
  notifyInfo: message => showToast(message, 'info'),
  // 成员行双击就地改名（#1684）：和标题栏、右键改名同一条保存路径。
  renameSession: (id, title) => window.__renameHubSession(id, title),
  // 侧栏目录标题行的「＋」或右键「在此目录新建会话」：打开启动中心并预选目录及对应工作路径（#1824 / #3561）。
  newSessionInFolder: (folderId, workspace) => window.LaunchCenter?.open('session', { sidebarFolderId: folderId, ...(workspace?.path ? { workspace } : {}) }),
  newSessionInPath: (dirPath, name) => window.LaunchCenter?.open('session', { workspace: { path: dirPath, name: name || '' } }),
  getLowOverhead: () => lowOverheadStore.get(),
  // 会话 logo 右下角的订阅账号序号：与底栏额度的 1/2 同一顺序；只有一个账号时不显示。
  subscriptionAccount: s => {
    try {
      const kind = String(s?.kind || '').replace(/-resume$/, '');
      if (kind !== 'claude' && kind !== 'codex' && kind !== 'gemini') return null;
      const rows = accountSnapshotForRender().accounts?.[kind === 'gemini' ? 'antigravity' : kind];
      if (!Array.isArray(rows) || rows.length < 2) return null;
      const id = kind === 'gemini' ? s.antigravityProfile : kind === 'claude' ? (s.claudeProfile || 'default') : (s.codexProfile || rows.find(r => r.selected)?.profileId);
      const index = rows.findIndex(r => r.profileId === id);
      return index < 0 ? null : { no: index + 1,
        label: (kind === 'gemini' && s.antigravityProfileLabel) || (kind === 'claude' && s.claudeProfileLabel) || rows[index].profileLabel || id };
    } catch { return null; }
  },
  requestSessionUsage: ids => ipcRenderer.send('session-usage:watch', ids),
  document,
  localStorage,
  sessionListEl,
  getSessions: () => sessions,
  getMeetings: () => meetings,
  getActiveSessionId: () => activeSessionId,
  getActiveMeetingId: () => activeMeetingId,
  isAiKind,
  modelShort,
  modelClass,
  escapeHtml,
  formatTime,
  pctClass: (pct) => pctClass(pct),
  getResourceUsage: () => systemResourceUsage,
  getProxyInfo: () => hubProxyInfo,
  getNetPassView: () => window.__hubFooterNetPass?.view?.() || null,
  selectSession: (id, opts) => selectSession(id, { ...opts, fromSidebar: true }),
  selectMeeting: (id, opts) => selectMeeting(id, opts),
  openContextMenu: (id, x, y) => openContextMenu(id, x, y),
  markAllSessionsRead: () => markAllSessionsRead(),
  markMeetingRead: id => markMeetingRead(id),
  // The sidebar DOM was just rebuilt; painting the composer here read layout
  // sidebar render. In the next frame that layout is shared with the paint.
  afterRender: () => { scheduleFloatingBarState(); },
  // 会话侧栏 A 版（公司版，renderer/sidebar-v3.js）：等你处理块、置顶在上、目录分组、底部固定归档。
  layoutV3: sidebarV3On,
  getArchiveHost: () => document.getElementById('sidebar-archive-host'),
  onSidebarSummary: summary => window.__hubSidebarV3?.setSessionCount(summary.sessions),
  backgroundInAssistant: () => !!window.__hubSidebarV3?.backgroundInAssistant?.(),
  onRevealTab: tab => { const v3 = window.__hubSidebarV3; if (v3 && v3.tab() !== tab && (tab === 'session' || v3.backgroundInAssistant())) v3.setTab(tab); },
  onBackgroundSummary: summary => window.__hubSidebarV3?.setBackgroundSummary?.(summary),
  channelSidebar: s => (s?.channelPrimary === 'structured' ? require('./channel-status').sidebarChannelNote(s, channelUi.store.get(s.id)) : null),
});
const renderSessionListNow = sessionListRenderer.renderSessionList;
window.__hubOpenArchiveDialog = () => sessionListRenderer.openArchiveDialog();
if (sidebarV3On) {
  try {
    window.__hubSidebarV3 = require('./sidebar-v3.js').installSidebarV3({
      document, window, ipcRenderer, storage: localStorage,
      assistantEnabled: require('../core/company-assistant/gate').companyAssistantEnabled(),
      getResidentAssistant: () => sessionListRenderer.residentAssistant(),
      selectSession: id => selectSession(id, { forceScrollBottom: true }),
      relativeTime: at => require('./sidebar-relative-time').sidebarRelativeTime(at),
    });
  } catch (error) { console.warn('[sidebar-v3] 会话侧栏 A 版未启动：', error.message); }
}
const renderSidebarStrip = sessionListRenderer.renderSidebarStrip;
const sidebarInsights = require('./sidebar-insights').createSidebarInsights({
  document, storage: localStorage,
  onExpand: () => { void refreshSystemResourceUsage(true); },
});
require('./resource-process-tooltip').attachResourceProcessTooltip({
  document, escapeHtml,
  request: () => ipcRenderer.invoke('get-resource-top-processes'),
});
require('./desktop-organizer-panel').attachDesktopOrganizerPanel({ document, escapeHtml, invoke: (channel, options) => ipcRenderer.invoke(channel, options) });
let diskReleasePanel = null;
const memoryReleasePanel = require('./memory-release-panel').attachMemoryReleasePanel({
  document, escapeHtml,
  onOpen: () => diskReleasePanel?.close(),
  request: () => ipcRenderer.invoke('get-memory-release-plan'),
  execute: keys => ipcRenderer.invoke('execute-memory-release', { keys }),
  lowOverhead: lowOverheadStore,
  onLowOverheadError: message => showToast(message, 'error'),
});
// R59 内存紧张就地提示：会话栏顶部 + 启动中心「新建会话」页顶部（renderer/memory-pressure-bar.js）。
try { require('./memory-pressure-bar').mountMemoryPressureBar({ document, window, ipcRenderer, escapeHtml, lowOverhead: lowOverheadStore }); } catch (error) { console.warn('[memory-pressure] mount failed:', error && error.message); }
// 入口只在内存面板顶部与设置「资源与后台」顶行（P1 v2：不再往已满的「常用」页加控件）。
// L5：低开销模式下只有当前及分屏可见的终端闪光标；分屏切回单屏、换副屏时也要重算（Gemini P2-2）。
function applyLowOverheadTerminals(state = lowOverheadStore.get()) {
  lowOverheadTerminalTuner.apply(terminalCache, state, sid => sid === activeSessionId || !!sessionSplit?.isVisible(sid));
}
lowOverheadStore.onChange(state => {
  applyLowOverheadTerminals(state);
  // 按电脑配置分档：切到轻载档（动画全停）时，已在跑的状态动画当场停。
  if (lowOverheadStore.tierPolicy()?.animation === 'none') { try { window.__hubAnimationBudget?.settleRunningStatus?.(); } catch {} }
  renderSidebarStrip();
});
void lowOverheadStore.refresh();
diskReleasePanel = require('./disk-release-panel').attachDiskReleasePanel({
  document, escapeHtml,
  onOpen: () => { memoryReleasePanel?.close(); window.__hubGuide?.close?.(); },
  onComplete: () => { void refreshSystemResourceUsage(true); },
  request: () => ipcRenderer.invoke('get-disk-release-plan'),
  analyzeUsage: () => ipcRenderer.invoke('get-disk-usage-analysis'),
  openFolder: dir => ipcRenderer.invoke('open-disk-usage-folder', { path: dir }),
  execute: options => ipcRenderer.invoke('execute-disk-release', options),
  getStatus: () => ipcRenderer.invoke('get-disk-release-status'),
  cancelScan: () => ipcRenderer.invoke('cancel-disk-release-scan'),
  subscribeProgress: callback => {
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('disk-release-progress', listener);
    return () => ipcRenderer.removeListener('disk-release-progress', listener);
  },
});
// 底栏「问问 Hub」（2026-11-19）：照随包的使用说明书答疑，只读一次性问答（renderer/help-ask-ui.js）。
// window.__hubHelpAsk：报错卡旁的「问问 Hub」按钮靠它带上报错文字打开面板（renderer/hub-error-card.js）；没装上时按钮不出现。
try { const helpAsk = require('./help-ask-ui.js').attachHelpAsk({ document, ipcRenderer, onOpen: () => window.__hubGuide?.close?.() }); if (helpAsk) window.__hubHelpAsk = helpAsk; } catch (error) { console.warn('[help-ask] 界面初始化失败：', error.message); }
// 底栏「用户群」弹层（r46；2026-11-28 起统一包也带）
{
  const userGroups = require('./welink-user-groups.js').attachWelinkUserGroups({
    document, clipboard,
    // 与底栏「分享」卡片互斥（同一位置、同一层级）
    onOpen: () => { diskReleasePanel?.close(); memoryReleasePanel?.close(); window.__hubShare?.close?.(); window.__hubGuide?.close?.(); },
  });
  window.__hubUserGroupsPanel = userGroups;
  // 一键入群（r47）：给弹层里没满的群加按钮
  const joinUi = userGroups ? require('./welink-join-ui.js').attachWelinkJoin({ document, panel: userGroups.panel, ipcRenderer }) : null;
  // 设置菜单「一键入群」和反馈里的「建议进群交流」（2026-11-26）复用同一个弹层：打开并直接入群（群由收件机挑没满的），
  // 结果、补填 WeLink 账号都在弹层里。
  if (userGroups && joinUi) {
    window.__hubUserGroups = { open: userGroups.open, joinNow: () => { userGroups.open(); void joinUi.join('', ''); } };
    window.__hubFeedback?.addGroupEntry?.();
  }
}
// 底栏「分享」（2026-12-09）：一键复制下载链接 + 用户群二维码，去 WeLink 粘贴。
try {
  window.__hubShare = require('./hub-share.js').attachHubShare({ document, ipcRenderer,
    onOpen: () => { diskReleasePanel?.close(); memoryReleasePanel?.close(); window.__hubUserGroupsPanel?.close?.(); window.__hubGuide?.close?.(); } });
} catch (error) { console.warn('[hub-share] 界面初始化失败：', error.message); }
// 底栏「新手指引」（2026-12-10）：弹窗列出稼先上的上手攻略，各页标题栏右侧挂小号「使用指南」（renderer/guide-blogs-ui.js）。
try {
  window.__hubGuide = require('./guide-blogs-ui.js').attachGuideBlogs({ document, shell,
    onOpen: () => { diskReleasePanel?.close(); memoryReleasePanel?.close(); window.__hubUserGroupsPanel?.close?.(); window.__hubShare?.close?.(); window.__hubHelpAsk?.close?.(); } });
} catch (error) { console.warn('[hub-guide] 界面初始化失败：', error.message); }
// 底栏会话胶囊与新版提示的点击（2026-11-27 底栏 B 版）。胶囊各段随刷新就地改、网络区偶尔整段重写，所以在稳定的 #sidebar-strip 上委托：
// 「等你 / 未读」复用侧栏「待你看」的跳转（同 Ctrl+J）；「会话 / 运行」打开「在跑一览」；新版提示打开更新窗口。
// 底栏「☆ 关注内源」（2026-12-09，renderer/footer-openx-follow.js）：公司版没关注过的才出现，启动 8 秒后静默查一次状态。
window.__hubFooterFollow = require('./footer-openx-follow.js').createFooterOpenxFollow({ ipcRenderer, toast: message => showToast(message), onChange: () => renderSidebarStrip() });
setTimeout(() => { void window.__hubFooterFollow?.refresh?.(); }, 8000);
document.getElementById('sidebar-strip')?.addEventListener('click', event => {
  // 状态点显示「需要放行」时，点它直接全局放行（不开 VPN 流量面板）。
  if (event.target.closest?.('.strip-net-status[data-net-pass]')) { void window.__hubFooterNetPass?.run?.(); return; }
  if (event.target.closest?.('.strip-follow')) { void window.__hubFooterFollow?.click?.(); return; }
  const seg = event.target.closest?.('[data-ses]');
  if (seg) {
    const kind = seg.dataset.ses;
    if (kind === 'waiting' || kind === 'unread') window.__hubAttentionJump?.jumpTo?.(kind);
    else document.getElementById('btn-running-overview')?.click();
    return;
  }
  if (event.target.closest?.('.strip-update')) window.__appUpdate?.openFromFooter?.();
});
document.addEventListener('hub:app-update-state', () => renderSidebarStrip());
// 桌宠「硬盘快满」卡片点开这里（2026-11-09）。
window.__hubOpenDiskRelease = () => diskReleasePanel?.open();
// 入口：底栏网络状态点、「⋯」弹层里的「VPN 流量」一行（window.__hubVpnTraffic.open）。
window.__hubVpnTraffic = require('./vpn-traffic-panel').attachVpnTrafficPanel({
  document, escapeHtml,
  request: range => ipcRenderer.invoke('get-vpn-traffic-report', { range }),
  getAlert: () => hubProxyInfo?.egress?.alert || null,
  acknowledge: async () => {
    const result = await ipcRenderer.invoke('acknowledge-network-egress-change').catch(() => null);
    if (result && result.status) {
      hubProxyInfo = { ...(hubProxyInfo || {}), egress: result.status };
      renderSidebarStrip();
      if (homeWorkbench) homeWorkbench.render();
    }
    return result;
  },
});

// 「已完成未读」组头上的「全部已读」：一次把所有会话和群聊的"答完了还没看"清掉。
// 三层都要落，少一层就会复活：
//   渲染层内存 → 侧栏立刻消失；state.json → 重启后不再回来；
//   主进程 sessionManager → 活会话的下一次 session-updated 广播不会把 unreadCount 推回来。
// 刻意不碰 needs-input：CLI 真卡在等用户输入时把它标成已读，等于替用户撒谎。
function markMeetingMemberRead(meetingId, sid, readContext = null) {
  const meeting = meetings[meetingId];
  const result = meetingUnread.readMeetingMember(meeting, sid, sessions, readContext);
  if (!result.changed) return false;
  if (result.sessionRead) {
    ipcRenderer.send('mark-sessions-read', { sessionIds: [sid] });
    schedulePersist();
  }
  scheduleSessionListRender();
  return true;
}
window.markMeetingMemberRead = markMeetingMemberRead;

function markMeetingRead(meetingId) {
  const result = meetingUnread.readMeeting(meetings[meetingId], sessions);
  if (!result.changed) return false;
  if (result.sessionIds.length) ipcRenderer.send('mark-sessions-read', { sessionIds: result.sessionIds });
  schedulePersist();
  scheduleSessionListRender();
  return true;
}

function markAllSessionsRead() {
  const clearedSessionIds = [];
  for (const session of sessions.values()) {
    if (session && clearSessionCompletedUnread(session)) clearedSessionIds.push(session.id);
  }
  let clearedMeeting = false;
  for (const meeting of Object.values(meetings || {})) {
    if (!meeting) continue;
    if (Math.max(0, Number(meeting.unreadCount) || 0) > 0) {
      meeting.unreadCount = 0;
      clearedMeeting = true;
    }
    if (meeting.unreadAnswered instanceof Set && meeting.unreadAnswered.size > 0) {
      meeting.unreadAnswered.clear();
      clearedMeeting = true;
    }
  }
  if (!clearedSessionIds.length && !clearedMeeting) return { ok: true, cleared: 0 };
  if (clearedSessionIds.length) {
    ipcRenderer.send('mark-sessions-read', { sessionIds: clearedSessionIds });
    schedulePersist();
  }
  scheduleSessionListRender();
  if (homeWorkbench) homeWorkbench.render();
  return { ok: true, cleared: clearedSessionIds.length };
}
// 最近一次键鼠操作的时间（节流记录），判断用户是不是真的在看用。
const userActivity = require('./viewing-state').createActivityTracker({ target: document });
// 会话此刻是否露在眼前（主屏或分屏的任一屏）：按键被拦的灰字从露出那刻起才开始倒计时。
function sessionShownNow(id) {
  try {
    // 在应用页、工作区、会议室，或全屏预览遮住对话区时，会话不算露在眼前（审查 r3 P2-2）。
    if (window.__hubPageOpen?.() || window.hubWorkspaces?.isOpen?.() || activeMeetingId || terminalPanelEl.style.display === 'none') return false;
    return document.visibilityState === 'visible' && (id === activeSessionId || !!sessionSplit?.isVisible(id));
  }
  catch { return false; }
}
// 主进程助理回收答完留着的会话前来问（包1#B）：这个会话此刻是否露在眼前。
window.__hubSessionShown = id => sessionShownNow(String(id || ''));
// Hub 窗口在前台（聚焦且可见，最小化时不可见）、近 2 分钟有键鼠操作、对话区没被全屏预览遮住，
// 且正看着这个会话（主屏或分屏聚焦的那一屏，不在应用页、工作区、会议室）（renderer/viewing-state.js）。
function isViewingSessionNow(id) {
  try {
    return require('./viewing-state').isViewingSession(id, {
      hasFocus: document.hasFocus(), visible: document.visibilityState === 'visible', recentlyActive: userActivity.recentlyActive(),
      pageOpen: !!(window.__hubPageOpen?.() || window.hubWorkspaces?.isOpen?.() || activeMeetingId),
      conversationHidden: terminalPanelEl.style.display === 'none',
      activeSessionId, focusedSplitId: sessionSplit?.focusedId?.(),
    });
  } catch { return false; }
}
const sessionReadyNotifier = createSessionReadyNotifier({
  ipcRenderer,
  getSessions: () => sessions,
  // 顶部已有这个会话的交卷/请拍板简述卡时，回执和桌宠不再重复说（renderer/brief-bar.js）。
  isCovered: id => !!window.__briefBar?.covers(id),
  // 正看着这个会话时不弹桌面小卡。
  isViewing: id => isViewingSessionNow(id),
});
// 等你确认时的提示音（Issue #206，默认关）：会话刚停到审批、选择处时响一声；正看着这个会话时不响（renderer/approval-chime.js）。
const approvalChime = require('./approval-chime.js').createApprovalChime({
  getSessions: () => sessions,
  isViewing: id => isViewingSessionNow(id),
});
function renderSessionSurfacesNow() {
  sessionReadyNotifier.scan();
  approvalChime.scan();
  renderSessionListNow();
  if (homeWorkbench) homeWorkbench.render();
  if (window.__hubStarterCard) window.__hubStarterCard.sync();
  if (claudeQuotaPanel) claudeQuotaPanel.render();
  // 「待你看」跟着侧栏重画刷新（事件驱动，包5#1）；它自己只留 15 秒兜底，窗口隐藏时不走。
  try { window.__hubAttentionJump?.refresh?.(); } catch {}
  // 进展卡的「在跑」上报也跟着状态变化走（隐藏时没有 3 秒轮询，包5 返工#6）。
  try { window.__progressReportRunning?.(); } catch {}
}
// 150 ms still reads as live, and halves full sidebar rebuilds while many
// agents stream status at once.
// 回车发出、按下鼠标都算「打完了」：发出后侧栏要尽快反映新消息，且推迟的重绘不能刚好落在用户去点下一个会话的那一下
// （行被重排，点到别的行上——群聊回车冒烟 2026-11-28 抓到）。发出后紧跟的输入框清空事件不重新计时。
let lastTypingAt = 0;
let typingEndedAt = 0;
const endTyping = () => { lastTypingAt = 0; typingEndedAt = Date.now(); };
for (const type of ['keydown', 'compositionupdate', 'input']) {
  document.addEventListener(type, (event) => {
    if (type === 'keydown' && event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && event.keyCode !== 229) { endTyping(); return; }
    if (type === 'input' && Date.now() - typingEndedAt < 200) return;
    lastTypingAt = Date.now();
  }, { capture: true, passive: true });
}
document.addEventListener('pointerdown', endTyping, { capture: true, passive: true });
const sidebarRenderCoalescer = createRenderCoalescer(renderSessionSurfacesNow, {
  delayMs: 150,
  deferWhile: () => Date.now() - lastTypingAt < 600 || !!sessionListRenderer.isPointerPressActive?.(),
  maxDeferMs: 1500,
});
function renderSessionList() {
  sidebarRenderCoalescer.cancel();
  renderSessionSurfacesNow();
}
function scheduleSessionListRender() {
  if (!initialSidebarBootDone) return;
  sidebarRenderCoalescer.schedule();
}

// 画面停刷的现场记录（写进 <数据目录>/logs/window-events.log，见 core/window-keep-rendering.js）：
// 页面被判成可见/不可见时记一笔；页面可见却超过 3 秒没出一帧，也记一笔（带当前视图与会话数），
// 用来区分「窗口被当成看不见」和「真的画不动」。每秒只排一次 requestAnimationFrame，开销可忽略。
(() => {
  const report = (event, extra = {}) => {
    try { ipcRenderer.send('hub:page-window-event', { event, view: typeof currentView === 'string' ? currentView : null, sessions: typeof sessions !== 'undefined' ? sessions.size : null, ...extra }); } catch {}
  };
  // 这里按浏览器原生的可见性记（黑屏取证要看 Chromium 自己怎么判）；最小化暂停刷新用的是 real-visibility 的有效值。
  const pageState = () => realVisibility ? realVisibility.nativeVisibilityState() : document.visibilityState;
  document.addEventListener('visibilitychange', () => report('visibility', { state: pageState(), windowHidden: !!realVisibility?.isWindowHidden() }));
  // 心跳：主进程据此判断界面线程是不是卡住了，卡住就记下正在跑的代码（core/renderer-crash-recovery.js）。
  // 心跳顺带报当前打开的群 / 会话：界面出事被重新载入后回到原来的页面（core/crash-restore-plan.js，负责人 #1362）。
  setInterval(() => {
    try {
      const meetingId = (typeof MeetingRoom !== 'undefined' && MeetingRoom.getActiveMeetingId?.()) || null;
      ipcRenderer.send('hub:renderer-heartbeat', { visibility: pageState(), view: { meetingId, sessionId: meetingId ? null : (activeSessionId || null) } });
    } catch {}
  }, 1000);
  let pendingSince = 0;
  let stalled = false;
  setInterval(() => {
    if (pageState() !== 'visible') { pendingSince = 0; return; }
    const now = performance.now();
    if (pendingSince) {
      if (!stalled && now - pendingSince > 3000) { stalled = true; report('frame-stall', { ms: Math.round(now - pendingSince) }); }
      return;
    }
    pendingSince = now;
    requestAnimationFrame(() => {
      if (stalled) report('frame-resume', { ms: Math.round(performance.now() - pendingSince) });
      stalled = false;
      pendingSince = 0;
    });
  }, 1000);
})();

ipcRenderer.on('desktop-notification:open-session', (_event, payload = {}) => {
  const sessionId = String(payload.sessionId || '');
  if (!sessionId || !sessions.has(sessionId)) return;
  void selectSession(sessionId, { forceScrollBottom: true });
});

// 底栏只显示 CPU / 内存 / 硬盘（2026-11-27 底栏 B 版）：不再问网速（常驻读网卡的 PowerShell 不再拉起），主进程也不再采 GPU。
async function refreshSystemResourceUsage(force = false) {
  if (document.hidden && force !== true) return;
  try {
    const next = await ipcRenderer.invoke('get-system-resource-usage', { force: force === true, extended: false });
    if (!next || (!Number.isFinite(next.cpuPct) && !Number.isFinite(next.memoryPct))) return;
    systemResourceUsage = { ...systemResourceUsage, ...next };
    renderSidebarStrip();
    if (homeWorkbench) homeWorkbench.render();
  } catch {}
}

// 配置与真实出口一起刷新。main 进程对外网探测有缓存，renderer
// 可以频繁读 IPC 而不会频繁请求地理服务。
async function refreshHubProxyInfo(options = {}) {
  if (document.hidden && options.force !== true) return;
  // 放行状态（成员版）跟着这次出口检查一起刷新，不另起定时器。
  void window.__hubFooterNetPass?.refresh?.();
  try {
    const [configResult, egressResult, notificationHealthResult, delayResult] = await Promise.allSettled([
      ipcRenderer.invoke('get-hub-config-raw'),
      ipcRenderer.invoke('get-network-egress-status', { force: options.force === true }),
      ipcRenderer.invoke('get-completion-notification-health'),
      ipcRenderer.invoke('get-clash-proxy-delay'),
    ]);
    const cfg = configResult.status === 'fulfilled' ? configResult.value : null;
    const egress = egressResult.status === 'fulfilled' ? egressResult.value : null;
    const notificationHealth = notificationHealthResult.status === 'fulfilled'
      ? notificationHealthResult.value
      : null;
    const clashDelay = delayResult.status === 'fulfilled' ? delayResult.value : { status: 'unavailable' };
    const next = {
      proxy: (cfg && cfg.proxy) || (hubProxyInfo && hubProxyInfo.proxy) || (egress && egress.proxyEndpoint) || '',
      notificationConfigured: cfg
        ? !!(cfg.notificationConfigured || cfg.feishuTargetSet || String(cfg.feishuTarget || '').trim())
        : !!(hubProxyInfo && hubProxyInfo.notificationConfigured),
      deepseekApiKeySet: cfg
        ? !!String(cfg.deepseekApiKey || '').trim()
        : !!(hubProxyInfo && hubProxyInfo.deepseekApiKeySet),
      egress: egress || (hubProxyInfo && hubProxyInfo.egress) || null,
      notificationHealth: notificationHealth || (hubProxyInfo && hubProxyInfo.notificationHealth) || null,
      clashDelay,
    };
    if (hubProxyInfo
        && hubProxyInfo.proxy === next.proxy
        && hubProxyInfo.notificationConfigured === next.notificationConfigured
        && hubProxyInfo.deepseekApiKeySet === next.deepseekApiKeySet
        && String(hubProxyInfo.clashDelay?.delayMs ?? '') === String(next.clashDelay?.delayMs ?? '')
        && hubProxyInfo.clashDelay?.status === next.clashDelay?.status
        && Number(hubProxyInfo.egress && hubProxyInfo.egress.checkedAt) === Number(next.egress && next.egress.checkedAt)
        && String(hubProxyInfo.egress && hubProxyInfo.egress.alert && hubProxyInfo.egress.alert.type || '')
          === String(next.egress && next.egress.alert && next.egress.alert.type || '')
        && Number(hubProxyInfo.notificationHealth && hubProxyInfo.notificationHealth.lastDelivery && hubProxyInfo.notificationHealth.lastDelivery.timestamp)
          === Number(next.notificationHealth && next.notificationHealth.lastDelivery && next.notificationHealth.lastDelivery.timestamp)
        && String(hubProxyInfo.notificationHealth && hubProxyInfo.notificationHealth.lastDelivery && hubProxyInfo.notificationHealth.lastDelivery.status || '')
          === String(next.notificationHealth && next.notificationHealth.lastDelivery && next.notificationHealth.lastDelivery.status || '')) return;
    hubProxyInfo = next;
    renderSidebarStrip();
    if (homeWorkbench) homeWorkbench.render();
  } catch {}
}
let activeMeetingId = null;
let meetings = {};

function formatRelativeTime(ts) {
  if (!ts) return '';
  const now = Math.floor(Date.now() / 1000);
  const diff = now - parseInt(ts);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}天前`;
  return formatBeijingMonthDay(parseInt(ts) * 1000);
}

function paintSidebarActiveTarget({ sessionId = null, meetingId = null } = {}) {
  if (!sessionListEl) return;
  sessionListEl.querySelectorAll('.session-item.selected').forEach(row => row.classList.remove('selected'));
  const selector = sessionId
    ? `[data-session-id="${CSS.escape(String(sessionId))}"]`
    : (meetingId ? `[data-meeting-id="${CSS.escape(String(meetingId))}"]` : '');
  if (!selector) return;
  const row = sessionListEl.querySelector(selector);
  if (row) {
    row.classList.add('selected');
    row.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
}

function paintSidebarResumePending(sessionId, pending) {
  if (!sessionListEl || !sessionId) return;
  const row = sessionListEl.querySelector(`[data-session-id="${CSS.escape(String(sessionId))}"]`);
  if (!row) return;
  row.classList.toggle('resuming', pending === true);
  if (pending === true) {
    row.title = '正在唤醒会话';
    const time = row.querySelector('.sl-time');
    if (time) time.textContent = '唤醒中…';
  }
}

function showDormantResumePlaceholder(session, error = null, { checking = false, timedOut = false, switching = false } = {}) {
  if (!terminalPanelEl || !session) return;
  suspendInactiveTerminalRenderers(null);
  terminalPanelEl.classList.remove('home-active');
  preserveAndClearTerminalPanel();
  const overlay = document.getElementById('msg-overlay');
  if (overlay) overlay.classList.add('hidden');
  if (emptyStateEl) emptyStateEl.style.display = 'none';
  const panel = document.createElement('div');
  panel.className = `session-resume-pending${error || timedOut ? ' failed' : ''}`;
  const spinner = document.createElement('span');
  spinner.className = 'session-resume-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  const copy = document.createElement('div');
  const title = document.createElement('strong');
  title.textContent = timedOut ? '唤醒没有完成' : error ? '会话唤醒失败' : switching ? '正在切换到终端方式…' : checking ? '正在检查会话…' : '正在唤醒会话…';
  const detail = document.createElement('span');
  detail.textContent = error || timedOut ? 'ⓘ'
    : `${session.title || 'Session'} · ${switching ? '卡片模式暂不可用，正在改用终端方式继续' : checking ? '正在确认会话可用' : '正在恢复原生 CLI 与历史上下文'}`;
  if (error || timedOut) {
    detail.title = error ? String(error.message || error)
      : '原唤醒可能仍在进行，结束前不能重试。可以先查看历史，或在原目录新建会话（不继承对话内容）。';
    detail.setAttribute('aria-label', '唤醒说明');
    detail.tabIndex = 0;
  }
  copy.append(title);
  copy.append(detail);
  if (!error && !timedOut) panel.append(spinner);
  panel.append(copy);
  terminalPanelEl.appendChild(panel);
  // pi 会话存的线路缺钥匙（r39 审查）：就地补 Key，保存后直接重新唤醒，不让用户去设置页找。
  if (error || timedOut) {
    const retry = document.createElement('button');
    retry.className = 'hub-button';
    retry.textContent = '重试';
    retry.hidden = true;
    retry.addEventListener('click', () => {
      if (retry.disabled || retry.hidden || !panel.isConnected || activeSessionId !== session.id) return;
      retry.disabled = true;
      void selectSession(session.id, { resumeRetry: true });
    });
    const history = document.createElement('button');
    history.className = 'hub-button';
    history.textContent = '查看已有历史';
    history.addEventListener('click', () => {
      if (!panel.isConnected || activeSessionId !== session.id) return;
      // 看历史也是新的选择意图，迟到的唤醒结果不能再抢回界面。
      const historyIntent = ++sessionOpenIntent;
      panel.remove();
      applyViewMode('card', { remember: false });
      if (overlay) overlay.classList.remove('hidden');
      void loadSessionHistoryToOverlay(session.id).catch(err => {
        if (activeSessionId === session.id && sessionOpenIntent === historyIntent) showDormantResumePlaceholder(session, err);
      });
    });
    const fresh = document.createElement('button');
    fresh.className = 'hub-button';
    fresh.textContent = '在原目录新建会话';
    fresh.title = '在原工作目录创建独立会话，不继承对话内容';
    fresh.addEventListener('click', () => {
      if (!panel.isConnected || activeSessionId !== session.id) return;
      ++sessionOpenIntent;
      window.WorkspaceController.openNewSessionModal({ kind: session.kind,
        ...(session.cwd ? { workspace: { path: session.cwd, label: session.workspaceLabel || session.title || '' } } : {}) });
    });
    const actions = document.createElement('div');
    actions.className = 'session-resume-actions';
    actions.append(retry);
    actions.append(history);
    actions.append(fresh);
    copy.append(actions);
    // 只做一次状态确认，不轮询、不取消未知进程。迟到回包不能改动已离开的页面。
    void ipcRenderer.invoke('resume-session:status', session.id).then(status => {
      if (panel.isConnected && activeSessionId === session.id && sessions.get(session.id)?.status === 'dormant') {
        retry.hidden = status?.canRetry !== true;
      }
    }).catch(() => {});
    if (!timedOut) void require('./pi-route-key-fix').mountPiRouteKeyFix(copy, { session, modelId: sessionModelId(session), ipc: ipcRenderer, replaceEl: detail,
      onRetry: () => selectSession(session.id) }).catch(err => console.warn('[pi-route-key-fix]', err && err.message));
  }
}


// 打开群时自动唤醒失败的时刻（按群）：失败后 5 分钟内打开同一个群不再自动重试、不再反复弹报错。
const memberWakeFailedAt = new Map();
const wakeDormantMeetingMembers = require('./meeting-member-wake.js').createMeetingMemberWake({
  getSession: id => sessions.get(id),
  resumeSession: id => resumeDormantSession(id),
});

// 群聊页脚本按需加载（包5#3）：meeting-room.js 约 530 KB，原来随主界面一起解析。现在第一次打开群聊时才加载，
// 加载期间界面中间出一张「正在打开群聊…」（并发打开只出一张、共用同一次加载），失败给一句原因 + 重试。
// 已有在跑（非休眠）的群、或新建了群时提前在后台只加载群聊页（为接后台推送），不连带公式组件；公式组件只在真有公式时加载。
const meetingRoomLoader = require('./lazy-scripts.js').createScriptLoader({ doc: document, src: 'meeting-room.js', ready: () => window.MeetingRoom || null });
const meetingRoomGate = require('./lazy-scripts.js').createLazyModule({
  load: () => meetingRoomLoader.load(),
  seed: room => {
    try { room.init?.(sessions, getOrCreateTerminal); } catch {}
    // 加载前已在跑的群补一次元数据（原来由 meeting-updated 逐条喂给群聊页）。
    for (const m of Object.values(meetings)) { if (m && m.status !== 'dormant') { try { room.updateMeetingData(m.id, m); } catch {} } }
  },
  makeNotice: () => require('./lazy-scripts.js').createLoadNotice({ doc: document, text: '正在打开群聊…' }),
  failText: error => `群聊页面没加载出来（${(error && error.message) || '未知原因'}），点「重试」再试一次`,
});
const meetingRoomReady = () => meetingRoomGate.ready();
function ensureMeetingRoom(opts = {}) {
  return meetingRoomGate.ensure(opts).catch(error => { console.warn('[meeting-room] 群聊页面加载失败：', error && error.message); throw error; });
}
window.__hubEnsureMeetingRoom = () => ensureMeetingRoom({ notice: true });
// 测试与外部脚本用：群聊页是否已加载并补好数据（可配合上面的 __hubEnsureMeetingRoom 先触发加载）。
window.__hubMeetingRoomReady = () => meetingRoomReady();
function maybePreloadMeetingRoom() {
  if (meetingRoomReady() || meetingRoomGate.loading()) return;
  if (!Object.values(meetings).some(m => m && m.status !== 'dormant')) return;
  void ensureMeetingRoom().catch(() => {});
}

async function selectMeeting(meetingId, opts = {}) {
  flushAllComposerDraftsNow();
  window.hubWorkspaces?.close();
  void savePreviewState({ nonBlocking: true });
  activeSessionId = null;
  turnCardRenderer.noteActiveSession();
  // 进群聊也算「点了别处」：唤醒中、正在打开的会话完成后不再把人拉回来（启动早期序号还没初始化时跳过）。
  try { sessionOpenIntent += 1; } catch (_) { /* 启动早期 */ }
  suspendInactiveTerminalRenderers(null);
  if (typeof cardMultiSelectController !== 'undefined') cardMultiSelectController.setVisible(false);
  activeMeetingId = meetingId;
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  // Stop background meeting PTY redraws at the main-process boundary. The room
  // renders transcript/card state, not xterm output; an individual member shell
  // will set focus again via selectSession when the user explicitly opens it.
  ipcRenderer.send('focus-session', { sessionId: null });

  if (terminalPanelEl) terminalPanelEl.style.display = 'none';
  if (terminalPanelEl) terminalPanelEl.classList.remove('home-active');
  if (window.__xresearchHide) window.__xresearchHide(); // 2026-07-23 投研面板互斥
  if (window.__studyHide) window.__studyHide(); // 2026-09-01 学习面板互斥
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__avatarHide?.(); window.__weclawHide?.(); window.__qingzhouHide?.(); window.__skillPlazaHide?.(); window.__communityHide?.(); window.__welinkBlackboardHide?.(); window.__teammatesHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.(); window.__webWorkspaceHide?.(); window.__annualBadgesHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__companyRoomsHide?.(); window.__profileHide?.();
  window.__rulesHide?.(); // 独立页面互斥
  window.__codeagentAccountsHide?.(); // Token 页同样让位：打开启动窗口时不收它，真进了会话 / 群聊才收
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
  setShellNavActive(null);
  if (emptyStateEl) emptyStateEl.style.display = 'none';
  // 会话分屏的左右窗格要跟着终端面板一起收起，不能等下一帧刷新工具栏：那一帧
  // 晚到（窗口在后台、主线程忙）时群聊只占右半边，成员双屏按半宽恢复阅读位置，
  // 铺满后就错位了（2026-10-14 e2e-group-member-split 复现）。
  sessionSplit?.sync();
  clearPreviewUI();

  let meeting = meetings[meetingId];
  // Explicit room navigation acknowledges the room and all current members.
  // Completion keys remain intact so old answer events cannot revive unread.
  if (meeting) {
    markMeetingRead(meetingId);
    let acknowledgedFailure = false;
    for (const sid of meeting.subSessions || []) {
      acknowledgedFailure = acknowledgeSessionFailureState(sid, { render: false }) || acknowledgedFailure;
    }
    if (acknowledgedFailure) schedulePersist();
  }
  paintSidebarActiveTarget({ meetingId });
  scheduleSessionListRender();
  // Opening a large room rebuilds the complete meeting surface and can take a
  // noticeable frame after a long run of terminal switches. Yield once after
  // painting the selected row so the first click always produces visible
  // feedback. The bounded timer keeps programmatic/background navigation from
  // waiting on Chromium's throttled rAF.
  await new Promise(resolve => {
    let settled = false;
    let paintTimer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      if (paintTimer) clearTimeout(paintTimer);
      resolve();
    };
    const fallbackTimer = setTimeout(done, 50);
    // A promise resolved directly inside rAF continues in a microtask before
    // Chromium paints. Hop through a zero-delay task so the selected row is
    // actually composited before room construction starts.
    requestAnimationFrame(() => { paintTimer = setTimeout(done, 0); });
  });
  if (activeMeetingId !== meetingId || activeSessionId !== null) return;
  if (!window.MeetingRoom || !meetingRoomReady()) {
    try { await ensureMeetingRoom({ notice: true, onRetry: () => { void selectMeeting(meetingId, opts); } }); } catch { return; }
    if (activeMeetingId !== meetingId || activeSessionId !== null) return;
  }
  // Creation/member updates can finish while the paint yield is pending.
  // Opening the captured partial snapshot would overwrite the completed room.
  meeting = meetings[meetingId];
  if (meeting && typeof MeetingRoom !== 'undefined') {
    let shouldWakeMembers = opts.wakeDormantMembers === true;
    const groupWasAwake = meeting.status !== 'dormant';
    if (meeting.status === 'dormant') {
      meeting.status = 'idle';
      // 2026-07-20 maintainer [修#2]：唤醒状态同步落后端——否则下一次 meeting-updated
      //   （发消息/auto-title 必触发）又把 dormant 覆盖回来，侧栏"等你 N"与
      //   respond pill 对该会议永久失声。后端 updateMeeting 的 allowed 字段含 status。
      ipcRenderer.send('update-meeting', { meetingId: meeting.id, fields: { status: 'idle' } });
      const workflow = meeting.serialWorkflow;
      const usesLazySerialWake = !!(
        workflow && workflow.enabled && !workflow.loop?.enabled
        && Array.isArray(workflow.steps) && workflow.steps.length
      );
      // Background navigation retains lazy serial wake. Explicit sidebar opening
      // wakes every dormant member, including unselected workflow participants,
      // unless caller explicitly disabled member wake (e.g. read-only inspection).
      if (opts.wakeDormantMembers !== false) shouldWakeMembers ||= !usesLazySerialWake;
    }
    // 群聊怎么快怎么来（2026-12-09）：群醒着、个别成员休眠了，打开群时就唤醒它，不等到发消息时才现场唤醒（最长 60 秒）。
    // 只唤醒当前打开的这个群；工作流群照旧按需唤醒；用户自己休眠的不叫醒；这个群上次唤醒失败后 5 分钟内不再自动重试。
    const sw = meeting.serialWorkflow;
    const workflowRoom = !!(sw && (sw.enabled === true || sw.loop?.enabled === true || sw.fileFlowVersion === 2 || sw.deliveryVersion === 1 || sw.conversationVersion === 1));
    const userSleep = require('./meeting-member-wake.js').USER_SLEEP_REASONS;
    const autoWake = opts.wakeDormantMembers !== false && groupWasAwake && meeting.groupChat === true && !workflowRoom
      && Date.now() - (memberWakeFailedAt.get(meeting.id) || 0) > 5 * 60 * 1000
      && (meeting.subSessions || []).some(id => sessions.get(id)?.status === 'dormant' && !userSleep.has(String(sessions.get(id)?.suspendReason || '')));
    if (autoWake) shouldWakeMembers = true;
    // 冷却对侧栏点开同样生效（复审 72fe68f74 P2-3）：群醒着、上次唤醒失败不到 5 分钟，就不再自动唤醒，发消息时照旧单独唤醒那位成员。
    // 整个群原本在休眠时不受影响（打开群必须把成员叫起来）。
    if (groupWasAwake && Date.now() - (memberWakeFailedAt.get(meeting.id) || 0) <= 5 * 60 * 1000) shouldWakeMembers = false;
    if (shouldWakeMembers) {
      // 小队群（侧栏点开、自动唤醒、整群休眠后打开都一样）只叫醒负责人（#1363 F，Issue #97）。
      void (async () => {
        const squad = meeting.groupChat === true ? await require('./squad-ui.js').load(meeting.id).catch(() => null) : null;
        const onlyIds = require('./meeting-member-wake.js').squadWakeTargets(meeting, squad?.config);
        return wakeDormantMeetingMembers(meeting, { skipUserSuspended: groupWasAwake, onlyIds });
      })().then(() => memberWakeFailedAt.delete(meeting.id), error => {
        memberWakeFailedAt.set(meeting.id, Date.now());
        // 不弹模态（2026-12-05 提示盘点 D32）：群聊照常打开，唤醒失败的成员给一条不挡操作的报错提示。
        showToast(`群聊“${meeting.title || meeting.id}”部分成员唤醒失败：${error.message}。给它发消息时会再唤醒一次；5 分钟后重新打开这个群聊也会再试。`, 'error');
      });
    }
    MeetingRoom.openMeeting(meetingId, meeting, {
      // 原样透传三态：true 侧栏置底、false 搜索命中不动、不传＝其他入口打开（定位到最新提问）。
      forceScrollBottom: opts.forceScrollBottom,
    });
  }

  await restorePreviewForContext(`meeting:${meetingId}`);
}

// --- Terminal management ---
// Load GPU renderer. Default is Canvas (stable + GPU-accelerated 2D). WebGL
// is faster but on some GPU/driver combos it leaves cursor ghosting artifacts
// in Claude Code's TUI redraw, so it's opt-in only.
// Override via localStorage: setItem('hub.renderer', 'canvas' | 'webgl' | 'dom')
function _loadCanvasRenderer(cached) {
  try {
    const canvas = new CanvasAddon();
    cached.terminal.loadAddon(canvas);
    cached._rendererAddon = canvas;
    cached._rendererMode = 'canvas';
    cached._gpuLoaded = true;
    return true;
  } catch (_) {
    cached._rendererAddon = null;
    cached._rendererMode = null;
    cached._gpuLoaded = false;
    return false;
  }
}

function loadGpuRenderer(cached) {
  if (cached._backstageReadable) return;
  if (cached._gpuLoaded) return;
  // 关闭了显卡加速时默认用 DOM：公司真机（2026-10-09）上 Canvas 在软件渲染下会让整个页面停止重绘，
  // 点「后台」后界面卡死、切回卡片也不恢复；DOM 渲染不依赖显卡。手动设置的 hub.renderer 仍然优先。
  const gpuDisabled = Array.isArray(process.argv) && process.argv.includes('--ai-hub-gpu-disabled');
  const pref = localStorage.getItem('hub.renderer') || (gpuDisabled ? 'dom' : 'canvas');
  if (pref === 'dom') {
    cached._rendererAddon = null;
    cached._rendererMode = 'dom';
    cached._gpuLoaded = true;
    return;
  }
  if (pref === 'webgl') {
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        if (cached._rendererAddon !== webgl) return;
        try { webgl.dispose(); } catch {}
        cached._rendererAddon = null;
        cached._rendererMode = null;
        cached._gpuLoaded = false;
        // Only recreate a surface for the visible terminal. Hidden xterms keep
        // parsing into their buffers without holding compositor resources.
        if (cached.container && cached.container.style.display !== 'none') {
          _loadCanvasRenderer(cached);
        }
      });
      cached.terminal.loadAddon(webgl);
      cached._rendererAddon = webgl;
      cached._rendererMode = 'webgl';
      cached._gpuLoaded = true;
      return;
    } catch (_) { /* fall through to canvas */ }
  }
  _loadCanvasRenderer(cached);
}

function unloadGpuRenderer(cached) {
  if (!cached) return false;
  const addon = cached._rendererAddon;
  if (addon) {
    try { addon.dispose(); } catch {}
  }
  const changed = !!addon || !!cached._gpuLoaded;
  cached._rendererAddon = null;
  cached._rendererMode = null;
  cached._gpuLoaded = false;
  return changed;
}

// The primary panel's terminal is covered by the card overlay in card view.
function setCardHiddenTerminal(cached, hidden) {
  if (!cached || !cached.container || cached.container.closest('.terminal-panel') !== terminalPanelEl) return;
  cached.container.style.display = hidden ? 'none' : 'block';
}

function suspendInactiveTerminalRenderers(activeId) {
  for (const [sessionId, cached] of terminalCache) {
    if (activeId && sessionId === activeId) continue;
    if (sessionSplit?.isVisible(sessionId)) continue;
    if (cached && cached.container) cached.container.style.display = 'none';
    if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
    unloadGpuRenderer(cached);
  }
}

function rememberComposerPickers(sessionId) {
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId === String(sessionId)) require('./composer-codeagent-skills').rememberOpenPicker(sessionId, bar._codeagentSkills);
  }
}
function disposeCachedTerminal(sessionId) {
  const cached = terminalCache.get(sessionId);
  if (!cached) return false;
  cached._codexBackstage?.dispose();
  if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
  if (cached._ro) cached._ro.disconnect();
  if (cached._resizeHandler) window.removeEventListener('resize', cached._resizeHandler);
  if (cached._fitRaf) cancelAnimationFrame(cached._fitRaf);
  if (cached._surfaceRecoveryRaf) cancelAnimationFrame(cached._surfaceRecoveryRaf);
  if (cached._codexBottomPinRaf) cancelAnimationFrame(cached._codexBottomPinRaf);
  if (cached._minimap) { try { cached._minimap.dispose(); } catch {} cached._minimap = null; }
  if (cached._codexAnswerAccent) { cached._codexAnswerAccent.dispose(); cached._codexAnswerAccent = null; }
  if (cached._navButtons) { try { cached._navButtons.dispose(); } catch {} cached._navButtons = null; }
  if (cached._floatingInput) { try { cached._floatingInput.dispose(); } catch {} cached._floatingInput = null; }
  if (cached._localPathLinkProvider) {
    try { cached._localPathLinkProvider.dispose(); } catch {}
    cached._localPathLinkProvider = null;
  }
  unloadGpuRenderer(cached);
  try { cached.terminal.dispose(); } catch {}
  try { cached.container.remove(); } catch {}
  terminalCache.delete(sessionId);
  composerHandover.drop(sessionId);
  return true;
}

async function closeSessionAsSleep(sessionId) {
  try {
    composerDraftDebouncer.flush(sessionId);
    // 草稿存盘失败不应让会话关不掉：提示后继续关闭。
    try { await nativeDraftControllers.get(sessionId)?.flush(); }
    catch (error) { showToast(`草稿未能保存：${error && error.message ? error.message : String(error)}`, 'error'); }
    const result = await ipcRenderer.invoke('close-session', sessionId);
    if (!result || !result.ok) {
      // 不弹模态（D33）：会话状态没变，报错提示说清原因，再点一次关闭即重试。
      showToast((result && result.message) || '关闭休眠失败，会话仍在运行；可再点一次关闭重试。', 'error');
    } else require('./sticky-notice').removeSessionNotices(document, sessionId); // 关掉（休眠）后它的「打开后台」类提示已无从处理，一并收掉
    return result || null;
  } catch (error) {
    showToast(`关闭休眠失败：${error && error.message ? error.message : String(error)}`, 'error');
    return null;
  }
}

function getOrCreateTerminal(sessionId) {
  if (terminalCache.has(sessionId)) {
    return terminalCache.get(sessionId);
  }
  const terminal = new Terminal({
    // 主题从 DOM 上现读，避免和 themeController 的构造顺序耦合。
    ...resolveXtermOptions(document.documentElement.getAttribute('data-theme'), sessions.get(sessionId)?.kind),
    fontSize: currentTerminalFontSize,
    lineHeight: isNativeAgent(sessions.get(sessionId)) ? 1.16 : 1.04,
    fontFamily: "'Cascadia Code', 'Consolas', 'Courier New', monospace",
    fontWeight: isCodexKind(sessions.get(sessionId)?.kind) ? '500' : 'normal',
    // 低开销模式（L5）开着时新终端回滚 3000 行；关闭时就是原来的 10000 行、光标闪烁。
    ...lowOverheadUi.initialTerminalOptions(lowOverheadStore.get(), lowOverheadStore.tierPolicy()),
    allowProposedApi: true,
    // Tells xterm the PTY backend is conpty so it parses native wrap sequences
    // (Windows 11 build >= 21376) and sets isWrapped correctly. Without this
    // xterm sees conpty's already-laid-out lines as separate explicit lines
    // and our path-link wrap-stitching breaks on long paths.
    ...(process.platform === 'win32' ? {
      windowsPty: {
        backend: 'conpty',
        buildNumber: parseInt(require('os').release().split('.').pop(), 10) || 0,
      },
    } : {}),
  });

  const fitAddon = new FitAddon();
  const searchAddon = new SearchAddon();
  terminal.loadAddon(fitAddon);
  terminal.loadAddon(new Unicode11Addon());
  terminal.loadAddon(searchAddon);
  // HTTP(S), file:// and local paths deliberately share one Hub link provider.
  // A separate xterm URL provider used to race this provider and made PTY clicks
  // behave differently from identical links in card view.
  const localPathLinkProvider = registerLocalPathLinks(terminal, sessionId);
  terminal.unicode.activeVersion = '11';

  terminal.onData((data) => {
    if (!terminalKeysAllowed(sessionId)) return;
    // 回灌历史快照时 xterm 会对快照里的旧查询（DA1 ESC[c、光标位置 ESC[6n…）再答一遍；这些回答早就答过了，
    // 再写进 CLI 会变成输入框里的「[?1;2c」，前面的 ESC 还可能打断正在跑的一轮（界面崩溃自动重载后实测）。
    if (terminalCache.get(sessionId)?._replayingSnapshot && isTerminalProtocolReply(data)) return;
    if (!isTerminalProtocolReply(data)) {
      if (data) clearSessionWaitingState(sessionId);
      let menuSelection = false;
      if (/^codex(?:-resume)?$/.test(sessions.get(sessionId)?.kind)) {
        try { menuSelection = modelUi.trackManualCodexPick(sessionId, terminal, data) === true; } catch { /* 观察失败也照常传递原始按键 */ }
      }
      trackPtyPromptInput(sessionId, data, menuSelection);
      if (hasPtyTakeoverInput(data)) cancelAutoResumeForTyping(sessionId);
    }
    ipcRenderer.send('terminal-input', { sessionId, data });
  });
  terminal.onBinary((data) => {
    if (!terminalKeysAllowed(sessionId)) return;
    ipcRenderer.send('terminal-input', { sessionId, data });
  });

  // Claude Code emits an OSC set-title escape sequence once near the start of a
  // conversation with an AI-generated short summary (e.g. "Greeting in Chinese").
  // xterm fires onTitleChange for it. We capture that as the session title
  // unless the user already renamed in Hub (userRenamed wins). Only for Claude
  // kinds — PowerShell emits title sequences on every prompt, which we don't want.
  // Migration-only DeepSeek sessions still run on Claude CLI. New DeepSeek
  // sessions use Codex and are titled by Hub's transcript-based auto-title path.
  const session = sessions.get(sessionId);
  const isClaudeKind = isClaudeRuntimeSession(session);
  if (isClaudeKind) {
    terminal.onTitleChange((newTitle) => {
      const s = sessions.get(sessionId);
      if (!s) return;
      if (s.userRenamed || s.autoTitleGenerated) return; // user's Hub rename / Hub auto-title is authoritative
      // 公司 Code Agent 的窗口标题是「🟡/🟢 + 用户刚发的那句话」或「opentui: 路径」，不是会话摘要，
      // 交给 Hub 自己的自动起名（2026-10-08 公司实测录屏）。
      if (String(s.kind || '').startsWith('codeagent')) return;
      // slot 化（2026-05-03 maintainer）：AI 群聊 sub session title 永久绑定 slot 名
      //   （Pikachu/Charmander/Squirtle），不接受 OSC 自动覆盖。
      //   主桌单 session（meetingId === null）仍走 OSC 自动命名（Claude 给的简短摘要）。
      if (s.meetingId) return;
      const clean = String(newTitle || '').trim();
      if (!shouldAcceptExternalSessionTitle(s, clean)) return;
      // 2026-05-24 maintainer：DeepSeek 中文自动命名启用时，OSC 是抢跑赛道（PTY 同步、~ms 内到达），
      //   会先于 DeepSeek HTTP（~数百 ms—秒）落地 s.title，导致 auto-title-manager 的
      //   isGenericAutoSessionTitle 检查失败、DeepSeek 中文结果被丢弃 → 用户全英文。
      //   解决：DeepSeek 启用时 OSC 仅记影子字段不动 s.title；让 DeepSeek 独占主标题。
      //   DeepSeek API 失败时 auto-title-manager 自己有 fallbackSessionTitleFromPrompt 兜底（中文）。
      if (_deepseekAutoTitleEnabled && s.kind === 'deepseek') {
        s.claudeAutoTitle = clean;
        return;
      }
      if (clean === s.title) return;
      s.title = clean;
      s.claudeAutoTitle = clean;
      // Persist server-side so reloads / session-updated echoes stay consistent.
      ipcRenderer.invoke('rename-session', { sessionId, title: clean, userRenamed: false });
    });
  }

  // Intercept Ctrl/Cmd+V ourselves (both text and image) — Electron's Chromium
  // doesn't fire paste events on xterm's helper textarea for real keystrokes.
  terminal.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;
    // Hub 全局快捷键（捕获阶段）已 preventDefault 的按键，xterm 不认，必须在这里拦住，否则同时写进 CLI。
    if (e.defaultPrevented) return false;
    if (['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
      markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId), {
        detachFromBottom: e.key === 'PageUp' || e.key === 'Home',
        attachToBottom: e.key === 'End',
      });
    }

    // --- Word-like selection editing on the input line ---
    if (terminal.hasSelection()) {
      const inputSel = getInputLineSelection(terminal);
      if (inputSel && inputSel.text.length > 0) {
        if (e.key === 'Backspace' || e.key === 'Delete') {
          e.preventDefault();
          deleteInputSelection(terminal, sessionId);
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'x' || e.key === 'X')) {
          e.preventDefault();
          void clipboardController.copyText(inputSel.text,{source:'terminal-cut'}).then(result=>{
            if (result.ok && getInputLineSelection(terminal)?.text === inputSel.text) deleteInputSelection(terminal, sessionId);
          });
          return false;
        }
        if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'v' || e.key === 'V')) {
          e.preventDefault();
          handlePasteForSession(sessionId,{beforePaste:()=>deleteInputSelection(terminal,sessionId)});
          return false;
        }
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.preventDefault();
          deleteInputSelection(terminal, sessionId, e.key);
          return false;
        }
      }
    }

    const mod = e.ctrlKey || e.metaKey;
    if (!mod || e.altKey) return true;

    // Ctrl+Up / Ctrl+Down — jump between user prompts
    if (!e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const c = terminalCache.get(sessionId);
      if (!c || !c._minimap) return true;
      if (isCodexOwnedTranscript(sessions.get(sessionId), terminal)) return true;
      const moved = e.key === 'ArrowUp' ? c._minimap.navPrev() : c._minimap.navNext();
      if (moved) {
        e.preventDefault();
        return false;
      }
      return true;
    }

    // Ctrl+V — paste (text or image)
    if (!e.shiftKey && (e.key === 'v' || e.key === 'V')) {
      e.preventDefault();
      handlePasteForSession(sessionId);
      return false;
    }
    // Ctrl+Shift+C — always copy selection (VSCode/Windows Terminal style)
    if (e.shiftKey && (e.key === 'C' || e.key === 'c')) {
      if (terminal.hasSelection()) {
        void clipboardController.copyText(terminal.getSelection(), { source: 'terminal' });
        e.preventDefault();
        return false;
      }
      return true;
    }
    // Ctrl+C — copy if there's a selection, else interrupt the current turn.
    if (!e.shiftKey && (e.key === 'c' || e.key === 'C')) {
      if (terminal.hasSelection()) {
        void clipboardController.copyText(terminal.getSelection(), { source: 'terminal' });
        e.preventDefault();
        return false;
      }
      // Native Claude has no PTY to send \x03 down: terminal.onData returns
      // early for this backend, so before this branch the key was swallowed in
      // the renderer and Ctrl+C did nothing at all -- no interrupt, no error.
      // Route it to the same control the ■ button uses. Codex native already
      // does the equivalent inside its own session (codex-native-session.js).
      if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') {
        e.preventDefault();
        void interruptNativeClaudeSession(sessionId);
        return false;
      }
      return true; // PTY sessions: xterm still sends it as SIGINT.
    }
    return true;
  });

  const container = document.createElement('div');
  container.style.cssText = 'width:100%;height:100%;display:none';

  const routeCodexTranscriptWheel = require('./codex-transcript-wheel').createCodexTranscriptWheelRouter({
    terminal,
    ownsTranscript: () => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
    WheelEvent: window.WheelEvent,
  });
  require('./codex-transcript-touch').attachCodexTranscriptTouch({
    container, terminal,
    ownsTranscript: () => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
    WheelEvent: window.WheelEvent,
  });
  terminal.attachCustomWheelEventHandler((event) => {
    if (routeCodexTranscriptWheel(event)) return false;
    if (!isNativeAgent(sessions.get(sessionId)) || sessions.get(sessionId)?.codeagentRunMode === 'serve' || event.ctrlKey || event.metaKey) return true;
    const viewport = terminal._core?.viewport;
    if (!viewport?.getLinesScrolled) return true;
    // Native backends display a plain output log. Scroll its logical buffer
    // directly: xterm's deferred DOM scroll event can be swallowed by a
    // concurrent replay/viewport sync and leave the reader pinned at the end.
    const lines = viewport.getLinesScrolled(event);
    if (!lines) return true;
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId), { detachFromBottom: lines < 0 });
    terminal.scrollLines(lines);
    event.preventDefault();
    return false;
  });

  // Drag-and-drop: dropping a file/folder into the terminal inserts its path(s).
  container.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  container.addEventListener('drop', async (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length === 0) return;
    try {
      const items = await require('./file-attachments').prepareFilePaths(ipcRenderer, files.map(droppedFilePath).filter(Boolean));
      terminal.paste(items.map(item => /\s/.test(item.path) ? `"${item.path}"` : item.path).join(' '));
      if (items.some(item => item.resized)) showToast('已自动缩放');
    } catch (error) { showToast('添加附件失败：' + error.message, 'error'); }
  });

  // Ctrl+wheel zoom — passive so xterm's own wheel-scroll stays on the
  // compositor thread. Chromium still lets us observe the event; we just
  // can't preventDefault. The browser's page-zoom on Ctrl+wheel is already
  // disabled globally in Electron for non-text areas.
  container.addEventListener('wheel', (e) => {
    if (window.__scrollDebug && window.__scrollDebug.isOn()) {
      window.__scrollDebug.log('wheel:before', { deltaY: e.deltaY, mode: e.deltaMode, ctrl: !!e.ctrlKey, ...window.__scrollDebug.snap(terminal, sessionId) });
      requestAnimationFrame(() => {
        window.__scrollDebug.log('wheel:after-raf', window.__scrollDebug.snap(terminal, sessionId));
      });
    }
    if (!e.ctrlKey && !e.metaKey) {
      const c = terminalCache.get(sessionId);
      markCodexUserScrollIntent(sessionId, c, { detachFromBottom: e.deltaY < 0 });
      updateCodexFollowBottomFromUserScroll(sessionId, c);
      return;
    }
    const delta = e.deltaY < 0 ? 1 : -1;
    setTerminalFontSize(currentTerminalFontSize + delta);
  }, { passive: true });

  container.addEventListener('pointerdown', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  container.addEventListener('mousedown', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  container.addEventListener('touchstart', () => {
    markCodexUserScrollIntent(sessionId, terminalCache.get(sessionId));
  }, { passive: true });

  // Click-to-position: clicking on the cursor's row sends arrow-key
  // sequences so the PTY moves the cursor to the clicked column.
  // We track where we last sent the cursor so rapid successive clicks
  // don't misfire when the PTY is still redrawing the input line
  // (cursorX briefly passes through 0 during redraws).
  let sentCursorCol = null;
  let sentCursorTimer = null;

  container.addEventListener('click', (e) => {
    if (terminal.hasSelection()) return;
    const coords = getTerminalCoords(terminal, container, e);
    if (!coords) return;

    const buf = terminal.buffer.active;
    const cursorAbsRow = buf.baseY + buf.cursorY;
    if (coords.row !== cursorAbsRow) return;

    const cursorCol = sentCursorCol ?? buf.cursorX;
    const diff = coords.col - cursorCol;
    if (diff === 0) { sentCursorCol = null; return; }

    sentCursorCol = coords.col;
    clearTimeout(sentCursorTimer);
    sentCursorTimer = setTimeout(() => { sentCursorCol = null; }, 300);

    const arrow = diff > 0 ? '\x1b[C' : '\x1b[D';
    const seq = arrow.repeat(Math.abs(diff));
    ipcRenderer.send('terminal-input', { sessionId, data: seq });
  });

  // Right-click: preserve the exact selection for copy; preview trims its own path.
  container.addEventListener('contextmenu', (e) => {
    const sel = terminal.getSelection();
    if (!sel.trim()) return;
    e.preventDefault();
    openTerminalContextMenu(sel, e.clientX, e.clientY);
  });

  const cached = {
    terminal, fitAddon, searchAddon, container, opened: false,
    // 换主题时按会话种类重选终端配色（见 theme-controller.resolveXtermOptions）。
    kind: sessions.get(sessionId)?.kind || '',
    _codexFollowBottom: true,
    _hydrated: false,
    _hydrating: false,
    _hydratedSeq: 0,
    _pendingOutput: [],
    _pendingOutputBytes: 0,
    _localPathLinkProvider: localPathLinkProvider,
    _deferredResizeSig: null,
    _needsPtyRedraw: false,
  };
  terminalCache.set(sessionId, cached);
  return cached;
}

// ── T6 冷杉 v2 · 统一工具栏 ────────────────────────────────────────────────
// 原生标题栏隐掉之后，#app-toolbar 就是窗口最顶上那 44px：它既是标题栏
// （可拖动、双击最大化），也是 T2 那条舞台头部的常驻版。舞台从此没有头部，
// 终端直接顶到卡片顶边。
//
// 为什么面包屑要「按屏幕反推」而不是「谁切视图谁通知」：主页 / 投研 / 学习 /
// 进展 / 群聊的切换分散在 shell-controller、study.js、progress-view.js、xresearch.js、
// meeting-room.js 好几处。逐个插一行刷新调用，只要将来有人新增一个视图忘了插，
// 工具栏就会停在上一个会话上 —— 那种 bug 不会有人报，只会让人觉得界面「有点不对」。
// 所以这里只认一件事实：现在屏幕上哪块主面板是可见的。
const toolbarCrumbEl = document.getElementById('toolbar-crumb');
const toolbarActionsEl = document.getElementById('toolbar-actions');
let _sessionExportStatus = null;
const sessionExportStatus = () => _sessionExportStatus || (_sessionExportStatus = require('./session-export-status').createSessionExportStatus({
  document, openFolder: filePath => ipcRenderer.invoke('show-in-folder', filePath),
}));
function exportSessionMarkdown(sessionId) {
  return require('./session-export').createSessionExporter({
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    getSession: id => sessions.get(id), toast: showToast,
  }).run(sessionId);
}
// 导出为离线网页（renderer/session-export-html.js）：带思考与工具过程、顶部居中显示进度，完成可打开所在文件夹。
function exportSessionHtml(sessionId) {
      const exportStatus = sessionExportStatus();
      // 上一次还在导出：进度条本来就在显示，不再覆写它的文字。
      if (exportStatus.busy) return null;
      return require('./session-export').createSessionExporter({
        invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
        getSession: id => sessions.get(id), toast: showToast, status: exportStatus,
        loadImage: require('./session-export-status').createImageLoader({ fs: require('fs'), path: require('path'), maxBytes: require('./session-export-html').MAX_IMAGE_BYTES }),
        // 会话上的账号字段（CodeAgent 号池、公司代理、Claude/Codex 配置）和本机用户名都从产物里隐去。
        secretsOf: session => [session.codeagentPoolAccount, session.codeagentPoolLabel, session.companyProxyAccount, session.companyProxyLabel,
          session.claudeProfile, session.claudeProfileLabel, session.codexProfile, session.codexProfileLabel, require('os').userInfo().username]
          .filter(value => typeof value === 'string'),
        homeDirs: [require('os').homedir()],
      }).run(sessionId, { format: 'html' });
}
// 2026-12-06 会话标题栏去掉「⋯」后，导出入口在侧栏会话右键菜单里（renderer/context-menus.js 调这里）。
// 「⋯ 更多操作」在 HUB-H 里所有页面都不再显示（非会话页本来就由 hw-shell.css 隐藏）；放大 / 缩小 / 重置缩放用 Ctrl + = / − / 0 或 Ctrl + 滚轮，
// 显示预设和卡片宽度在左下「主题」弹层里。
window.__exportSession = (sessionId, format) => (sessions.has(sessionId)
  ? (format === 'html' ? exportSessionHtml(sessionId) : exportSessionMarkdown(sessionId)) : null);
// 会话「详细信息 · 体检」（2026-12-11，renderer/session-health-view.js）：右键菜单、侧栏「详细信息」行尾「体检」打开；
// 一键反馈经 __sessionHealth.devMetrics 给维护人附开发者指标（缓存读写、命中率、按模型调用、最近错误原文摘要）。
window.__sessionHealth = require('./session-health-view.js').createSessionHealthView({
  document, ipcRenderer, modelShort,
  getSession: id => sessions.get(id) || null,
  // 卡片视图正开着这个会话时，实时轮次带工具开始时间与首次响应（记录文件里没有）。同一时刻的提问排在回答前面。
  getLiveTurns: id => (id === activeSessionId && window._sessionTurns instanceof Map && window._sessionTurns.size
    ? [...window._sessionTurns.values()].filter(t => t && (t.role === 'user' || t.role === 'assistant'))
      .map((t, i) => [t, i]).sort(([a, i], [b, j]) => ((a.ts || 0) - (b.ts || 0)) || ((a.role === 'user' ? 0 : 1) - (b.role === 'user' ? 0 : 1)) || (i - j)).map(([t]) => t)
    : null),
  getActiveSessionId: () => activeSessionId,
  openSession: id => { void selectSession(id); },
  getAccountRemaining: session => {
    const kind = String(session.kind || '').replace(/-resume$/, '');
    // CodeAgent：号池今日 token 用量（codeagent-quota-bar 的同一份读数），剩余 = 100% − 已用。
    if (require('../core/ai-kinds').isCodeAgentKind(kind)) {
      const bar = require('./codeagent-quota-bar.js');
      const target = bar.quotaTargetFor(session);
      const tu = target ? bar.tokenUsage(window.codeagentQuotaBar?.usageFor?.(target.account), target.model) : null;
      return tu && Number.isFinite(tu.pct) ? { value: `${Math.max(0, Math.round(100 - tu.pct))}%`, label: '号池今日剩余' } : null;
    }
    const provider = kind === 'claude' ? 'claude' : kind === 'codex' ? 'codex' : '';
    if (!provider) return null;
    const rows = accountUsageController.getSnapshot()?.accounts?.[provider] || [];
    const want = provider === 'claude' ? (session.claudeProfile || 'default') : (session.codexProfile || '');
    const row = rows.find(r => r.profileId === want) || (want ? null : rows.find(r => r.selected));
    const left = w => (Number.isFinite(w?.pct) ? Math.max(0, 100 - Math.min(100, w.pct)) : null);
    const h5 = left(row?.usage5h), d7 = left(row?.usage7d);
    if (h5 === null && d7 === null) return null;
    if (h5 !== null && d7 !== null) return { value: `${Math.round(h5)}% / ${Math.round(d7)}%`, label: '账号剩余（5 小时 / 7 天窗口）' };
    return h5 !== null ? { value: `${Math.round(h5)}%`, label: '账号剩余（5 小时窗口）' } : { value: `${Math.round(d7)}%`, label: '账号剩余（7 天窗口）' };
  },
  notify: text => { try { require('./groupchat-fork-ui.js').showForkToast(document, text); } catch { /* 提示失败不影响已发送 */ } },
});
// 侧栏「详细信息」行尾的「体检」：捕获阶段接住按下与点击，不触发选中、拖动、重画会话行（按下就重画会让点击落空）。
for (const type of ['pointerdown', 'mousedown', 'click']) {
  document.addEventListener(type, event => {
    const btn = event.target?.closest?.('[data-health-id]');
    if (!btn) return;
    event.preventDefault(); event.stopPropagation();
    if (type === 'click') window.__sessionHealth.open(btn.dataset.healthId);
  }, true);
}
// #157：本机 CodeAgent 卡片模式会话的右键菜单里给「改用终端模式继续」（#3050：原地改终端、接着原对话，不再新建）（renderer/context-menus.js 调这里）。
// 沿用原会话的工作目录、账号（号池号或个人账号）和思考强度；启动中心记住了「只允许改工作目录内的文件」时带上守卫。
// 防重入：进行中再右键看到的是禁用的「正在…」，连点只建一个；结束（成功或失败）恢复。
// 原地改终端失败（旧卡片已休眠、终端没起来）：不留一直转圈的「正在切换」，落到可重试的休眠说明。
ipcRenderer.on('card-to-terminal-failed', (_event, payload = {}) => {
  try {
    // 运行方式在主进程已改回卡片（磁盘那份）：界面这份也改回，再点开按卡片模式唤醒。
    const local = sessions.get(payload.sessionId);
    if (local) local.codeagentRunMode = 'serve';
    restartInPlaceFailed(payload.sessionId, (payload.message || '终端没有起来') + '。原卡片会话已保留，点开可继续');
  } catch { /* 会话已不在 */ }
});
let liteToTerminalBusy = false;
window.__liteToTerminal = {
  // 休眠中的卡片不给这一项（主进程那边没有活会话可切，R20 Gemini P1-3）：点开唤醒后再切。
  eligible: sessionId => { const s = sessions.get(sessionId); return !!s && s.status !== 'dormant' && require('../core/codeagent-lite-limits').isLocalCardSession(s); },
  busy: () => liteToTerminalBusy,
  run: async sessionId => {
    const limits = require('../core/codeagent-lite-limits');
    const s = sessions.get(sessionId);
    if (liteToTerminalBusy || !limits.isLocalCardSession(s)) return null;
    liteToTerminalBusy = true;
    showToast(limits.MENU_BUSY, 'info');
    const tr = require('../core/i18n').t;
    try {
      // #3050：原地改成终端、接着原对话（同一会话），不再新建一个空对话。
      const switched = await ipcRenderer.invoke('codeagent:card-to-terminal', { sessionId });
      if (switched && switched.ok !== false) { if (typeof selectSession === 'function' && (typeof activeSessionId === 'undefined' || activeSessionId !== sessionId)) selectSession(sessionId); return switched; }
      showToast(tr(limits.MENU_FAIL, switched?.message || switched?.error || tr('原因未知')), 'error');
      return null;
    } catch (error) {
      showToast(tr(limits.MENU_FAIL, error?.message || String(error)), 'error');
      return null;
    } finally { liteToTerminalBusy = false; }
  },
};
require('./toolbar-more').initToolbarMore({
  document,
  zoom: delta => applyZoom(delta === 0 ? 100 : currentZoom + delta * ZOOM_PERCENT_STEP),
  exportConversation: {
    available: () => !currentAppToolbarView() && !!activeSessionId && sessions.has(activeSessionId),
    run: () => exportSessionMarkdown(activeSessionId),
    runHtml: () => exportSessionHtml(activeSessionId),
  },
});
// 会话顶栏窄窗时把次要控件收进「⋯ 更多操作」（#2647）。
require('./toolbar-overflow').initToolbarOverflow({ document, window });
try { require('./toolbar-style-panel').installToolbarStylePanel({ document, window }); }
catch (error) { console.warn('[toolbar] 样式面板未启用：', error && error.message); }
const backstageButton = document.getElementById('btn-backstage');
// CodeAgent 卡片视图顶部提示条（renderer/codeagent-card-hint.js，2026-12-02）：首句前提示「异常先点后台」，有回答自动消失。
const codeagentCardHint = require('../core/distribution').kindAllowed('codeagent') ? require('./codeagent-card-hint').createCodeAgentCardHint({
  document, storage: localStorage, isCodeAgentKind,
  channelClassOf: session => backstageMatrix.sessionChannelClass(session),
  getActiveSessionId: () => activeSessionId,
  clickBackstage: () => backstageButton?.click(),
}) : null;
// C30b：卡片方式没起来、已改用终端继续的 CodeAgent 会话，卡片视图顶部给一句人话和脱敏后的原因（renderer/codeagent-fallback-notice.js）。
const codeagentFallbackNotice = require('../core/distribution').kindAllowed('codeagent') ? require('./codeagent-fallback-notice').createFallbackNotice({
  document, storage: localStorage, isCodeAgentKind, t: require('../core/i18n').t,
}) : null;
function syncFallbackNotice(visible = !!activeSessionId && !currentAppToolbarView()) {
  codeagentFallbackNotice?.sync({ session: activeSessionId ? sessions.get(activeSessionId) : null, view: currentView, visible });
}
// 切界面语言时正在显示的提示条当场换语言（整条标了 data-i18n-skip，DOM 翻译器不碰它，复审 r3 P2-1）。
if (codeagentFallbackNotice) require('../core/i18n').onLanguageChange(() => syncFallbackNotice());
const backstageMatrix = require('./backstage-session-matrix');
// 「⋯ 收起真实终端」后回卡片（C29）：立即交回马上切；登记延后的，等这一轮结束、交回真正完成（phase=active 且
// channel=structured）时再切；交接中、失败、回滚都不切（renderer/channel-handback-view.js）。
const handbackView = require('./channel-handback-view').createHandbackViewReturn({
  getActiveSessionId: () => activeSessionId,
  getCurrentView: () => currentView,
  isBackstageOf: id => (activeSessionId === id && currentView === 'pty')
    || (sessionSplit?.secondary?.()?.sessionId === id && sessionSplit.secondary().mode() === 'pty'),
  applyCardView: id => {
    if (activeSessionId === id && currentView === 'pty') { applyViewMode('card'); return; }
    const sec = sessionSplit?.secondary?.();
    if (sec && sec.sessionId === id && sec.mode() === 'pty') {
      _secondaryDeferredOpen.delete(id);
      sec._backstageSeq = (sec._backstageSeq || 0) + 1;
      sec.toggleMode();
      window.__hubReportMemberChannelView(id, false);
      window.__hubReleaseMemberRealTerminal(id);
      syncBackstageButton();
    }
  },
  stateOf: id => channelUi.store.get(id),
});
const channelUi = require('./channel-ui').createChannelUi({ document, ipcRenderer,
  getSession: id => sessions.get(id),
  getActiveSessionId: () => activeSessionId,
  getOverlay: () => document.getElementById('msg-overlay'),
  terminalSize: sessionId => channelTerminalSize(sessionId),
  showToast: (message, level) => showToast(message, level),
  onTakeover: (sessionId, to) => channelTakeover(sessionId, to),
  onWithdrawn: (_sessionId, card) => { card?.remove?.(); showToast('已撤回，这句没有发出；按 ↑ 可找回原文', 'info'); },
  onChange: sessionId => {
    const session = sessions.get(sessionId);
    if (session && backstageMatrix.sessionChannelClass(session) === 'structured') {
      terminalCache.get(sessionId)?._codexBackstage?.setChannel?.(channelUi.statusFor(session));
      syncChannelTerminalStdin(sessionId);
      syncChannelWarmup(sessionId);
    }
    handbackView.onChannel(sessionId);
    const sec = sessionSplit?.secondary?.();
    const rawSt = channelUi.store.get(sessionId);
    const chSt = channelUi.statusFor(session);
    const pendingOpen = _secondaryDeferredOpen.get(sessionId);
    if (pendingOpen) {
      const stillValid = sec === pendingOpen.sec && sec?.sessionId === sessionId && sec._backstageSeq === pendingOpen.seq;
      if (!stillValid) {
        _secondaryDeferredOpen.delete(sessionId);
      } else if (rawSt?.phase === 'handing-off' || chSt?.busy) {
        pendingOpen.sawHandoff = true;
      } else if (chSt?.channel === 'pty' || chSt?.channel === 'pty-attached') {
        _secondaryDeferredOpen.delete(sessionId);
        const cached = terminalCache.get(sessionId);
        cached?._codexBackstage?.showTerminal?.();
        if (isSecondaryPaneVisible(sec, sessionId) && sec.mode() === 'pty' && cached) loadGpuRenderer(cached);
      } else if (chSt?.channel === 'structured' && !chSt.terminalDeferred) {
        const epochAdvanced = Number.isFinite(rawSt?.epoch) && Number.isFinite(pendingOpen.startEpoch) && rawSt.epoch > pendingOpen.startEpoch;
        const reasonStr = String(rawSt?.reason || '');
        const newFailReason = reasonStr && reasonStr !== pendingOpen.startReason && /(?:后台这次没打开|这次没能回到卡片|交接失败|已留在原通道|终端没挂上)/.test(reasonStr);
        if (pendingOpen.sawHandoff || epochAdvanced || newFailReason || rawSt?.phase === 'failed' || rawSt?.phase === 'fencePersistFailed' || !!rawSt?.hotAttachFailed) {
          _secondaryDeferredOpen.delete(sessionId);
          if (sec.mode() === 'pty') sec.toggleMode();
        }
      }
    }
    const secViewingPty = !!(sec && isSecondaryPaneVisible(sec, sessionId) && sec.mode() === 'pty');
    if (_splitChannelViewed.has(sessionId) || secViewingPty) {
      const chNow = chSt?.channel;
      const inHandoff = rawSt?.phase === 'handing-off' || chSt?.busy;
      if ((chNow === 'pty' || chNow === 'pty-attached') && !inHandoff) {
        if (secViewingPty) window.__hubReportMemberChannelView(sessionId, true);
        else sendChannelView(sessionId, true);
      } else if (sec && sec.sessionId === sessionId) {
        syncSecondaryChannelView(sessionId);
      }
    }
    if (sessionId === activeSessionId) { scheduleFloatingBarState(); syncBackstageButton(); }
    else if (sec && sec.sessionId === sessionId) { sec.updateStatus(); syncBackstageButton(); }
    if (session?.channelPrimary === 'structured') scheduleSessionListRender();
  },
});
// 在输入栏状态行常驻一句灰字说明原因；恢复可输入或一阵子没再被拦后自动消失（paintComposer 里按 inputDroppedNotes 画）。
const inputDroppedNotes = require('./channel-status').createInputDroppedNotes();
ipcRenderer.on('channel-input-dropped', (_event, payload = {}) => {
  const sessionId = payload.sessionId;
  if (!sessionId || sessions.get(sessionId)?.channelPrimary !== 'structured') return;
  inputDroppedNotes.note(sessionId, payload, { writable: channelTerminalWritable(sessionId), visible: sessionShownNow(sessionId) });
  // 主屏或分屏副窗格里看得见这个会话就立刻重画，灰字马上出现。
  if (sessionShownNow(sessionId)) scheduleFloatingBarState();
});
// 终端键盘放不放行：结构化会话只在真实终端是写入方（pty / pty-attached）且不在交接、不在往终端送排队的话时放行；
// 其他会话沿用原规则（结构化 Claude 引擎后端的终端只是只读记录）。
function channelTerminalWritable(sessionId) {
  const st = channelUi.store.get(sessionId);
  const channel = channelUi.statusFor(sessions.get(sessionId)).channel;
  if (st && (st.phase === 'handing-off' || st.phase === 'fencePersistFailed')) return false;
  if (channel === 'pty' && st && st.outboxPending > 0) return false;
  return channel === 'pty' || channel === 'pty-attached';
}
function terminalKeysAllowed(sessionId) {
  const session = sessions.get(sessionId);
  if (session?.channelPrimary === 'structured') return channelTerminalWritable(sessionId);
  return session?.runtimeBackend !== 'claude-stream-json';
}
function syncChannelTerminalStdin(sessionId) {
  const terminal = terminalCache.get(sessionId)?.terminal;
  if (!terminal || sessions.get(sessionId)?.channelPrimary !== 'structured') return;
  const disable = !channelTerminalWritable(sessionId);
  if (terminal.options.disableStdin !== disable) terminal.options.disableStdin = disable;
}
// 起终端时用渲染端最后一次 fit 的尺寸，终端一出来就是对的宽高。
function channelTerminalSize(sessionId) {
  const terminal = terminalCache.get(sessionId)?.terminal;
  return terminal && terminal.cols > 0 && terminal.rows > 0 ? { cols: terminal.cols, rows: terminal.rows } : {};
}
// 打开真实终端时盖 terminal-warmup 冷启动动画并显示「已等待 N 秒」；交接结束（到终端）或失败、回滚时撤掉。
// 收尾判断在 terminal-warmup.js 的 createChannelWarmupGate：发起时的「结构化 · 空闲」状态不算交接结束。
let _channelWarmupGate = null;
function channelWarmupGate() {
  if (!_channelWarmupGate) _channelWarmupGate = require('./terminal-warmup').createChannelWarmupGate({ warmup: terminalWarmup, getState: id => channelUi.store.get(id) });
  return _channelWarmupGate;
}
function syncChannelWarmup(sessionId) { channelWarmupGate().sync(sessionId); }
function beginChannelWarmup(sessionId) {
  const session = sessions.get(sessionId);
  const ch = channelUi.statusFor(session);
  if (ch.channel !== 'structured' || activeSessionId !== sessionId) return;
  const expectSec = require('./channel-status').HANDOFF_ETA_SEC[ch.family]?.pty || 0;
  channelWarmupGate().begin(sessionId, { elapsed: { expectSec } });
}
// 打开 / 收起真实终端：打开后留在后台看真实终端；收起后回卡片视图——立即交回马上切，登记延后的在这一轮结束、
// 真正交回时切（C29：以前只在立即交回时切，延后那次交回完成后界面停在后台工作记录页）。
function channelTakeover(sessionId, to) {
  const opening = !/^structured|^cancel|^send-now/.test(to);
  const closing = /^structured/.test(to);
  if (closing) handbackView.arm(sessionId);
  else if (opening || to === 'cancel') handbackView.cancel(sessionId);
  if (opening && activeSessionId === sessionId && currentView !== 'pty') applyViewMode('pty');
  if (opening) beginChannelWarmup(sessionId);
  return channelUi.takeover(sessionId, to, channelTerminalSize(sessionId)).then(result => {
    if (opening) channelWarmupGate().settle(sessionId, result);
    if (closing) handbackView.settle(sessionId, result);
    return result;
  });
}
function deferredOpenHintShown() {
  try {
    if (localStorage.getItem('hub.channel.deferred-open-hint') === '1') return true;
    localStorage.setItem('hub.channel.deferred-open-hint', '1');
  } catch {}
  return false;
}
// 打开 / 收起真实终端：'pty-now' 立即打开（点「后台」）；'pty' 在回合进行中由主进程登记为本轮结束后打开（业务页「查看后台」）。
async function openRealTerminalFromMenu(sessionId, to) {
  if (!sessionId) return null;
  if (to === 'cancel') {
    // 取消「本轮结束后收起 / 打开」：不再在交回时自动切回卡片（C29）；若副窗格有延后打开登记，同步退回卡片。
    handbackView.cancel(sessionId);
    const pendingOpen = _secondaryDeferredOpen.get(sessionId);
    if (pendingOpen) {
      _secondaryDeferredOpen.delete(sessionId);
      const curSec = sessionSplit?.secondary?.();
      if (curSec === pendingOpen.sec && curSec?.sessionId === sessionId && curSec._backstageSeq === pendingOpen.seq
        && curSec.mode() === 'pty' && channelUi.statusFor(sessions.get(sessionId))?.channel === 'structured') {
        curSec.toggleMode();
        syncSecondaryChannelView(sessionId);
      }
    }
    const result = await channelUi.takeover(sessionId, 'cancel');
    if (result?.ok !== false) showToast('已取消', 'info');
    syncBackstageButton();
    return result;
  }
  const result = await channelTakeover(sessionId, to);
  // 「本轮结束后打开」只第一次提示怎么立即打开或取消；之后右键菜单里的条目就够了（少打扰）。
  // 收起登记延后时不弹这句（它说的是「打开」）。
  if (result?.deferred && !/^structured/.test(to) && !deferredOpenHintShown()) showToast('这一轮答完后打开真实终端；不想等就右键「后台」选「立即打开真实终端」或取消', 'info');
  syncBackstageButton();
  return result;
}
// 告诉主进程用户是不是正看着某个结构化会话的真实终端（离开满 3 分钟、没回合、没排队 → 主进程静默收起）。
let _channelViewReported = { sessionId: null, viewing: false };
const _splitChannelViewed = new Set();
function sendChannelView(id, viewing) {
  if (!id || !channelUi.statusFor(sessions.get(id)).channel) return;
  void ipcRenderer.invoke('channel:view', { sessionId: id, viewing: !!viewing }).catch(() => {});
}
function reportChannelView() {
  const sessionId = activeSessionId || null;
  const channel = sessionId ? channelUi.statusFor(sessions.get(sessionId)).channel : null;
  const viewing = !!sessionId && currentView === 'pty' && (channel === 'pty' || channel === 'pty-attached');
  const last = _channelViewReported;
  if (last.sessionId === sessionId && last.viewing === viewing) return;
  _channelViewReported = { sessionId, viewing };
  if (last.sessionId && last.sessionId !== sessionId && last.viewing && !_splitChannelViewed.has(last.sessionId)) sendChannelView(last.sessionId, false);
  if (sessionId) sendChannelView(sessionId, viewing || _splitChannelViewed.has(sessionId));
}
window.__hubReportMemberChannelView = (sessionId, viewing) => {
  if (!sessionId) return;
  const want = !!viewing;
  const had = _splitChannelViewed.has(sessionId);
  if (want) _splitChannelViewed.add(sessionId); else _splitChannelViewed.delete(sessionId);
  if (want === had) return;
  const mainViewing = _channelViewReported.sessionId === sessionId && _channelViewReported.viewing;
  sendChannelView(sessionId, want || mainViewing);
};
const _secondaryDeferredOpen = new Map();
function isSecondaryPaneVisible(sec, sid = sec?.sessionId) {
  if (!sec || !sid || sessionSplit?.secondary?.() !== sec || sec.sessionId !== sid) return false;
  return typeof sessionSplit?.isVisible === 'function' ? !!sessionSplit.isVisible(sid) : true;
}
function syncSecondaryChannelView(sid) {
  if (!sid) return;
  const curSec = sessionSplit?.secondary?.();
  const rawSt = channelUi.store?.get?.(sid);
  const chSt = channelUi.statusFor(sessions.get(sid));
  const ch = chSt?.channel;
  const inHandoff = rawSt?.phase === 'handing-off' || chSt?.busy;
  const viewing = !!(curSec && isSecondaryPaneVisible(curSec, sid) && curSec.mode() === 'pty' && (ch === 'pty' || ch === 'pty-attached') && !inHandoff);
  window.__hubReportMemberChannelView(sid, viewing);
}
function shouldHoldSecondaryLegacyTerminal(sid) {
  const curSec = sessionSplit?.secondary?.();
  const s = sessions.get(sid);
  return !!(curSec && isSecondaryPaneVisible(curSec, sid) && curSec.mode() === 'pty' && backstageMatrix.sessionChannelClass(s) === 'legacy-pilot');
}
function focusedBackstageSessionId() {
  if (sessionSplit?.isSecondaryFocused()) {
    const sid = sessionSplit.secondary()?.sessionId || null;
    return sid && !isWebSplitTarget(sid) ? sid : null;
  }
  return activeSessionId || null;
}
function openStructuredWorklog(sessionId) {
  if (!sessionId) return;
  if (sessionSplit?.isSecondaryFocused()) {
    const sec = sessionSplit.secondary();
    if (!sec || sec.sessionId !== sessionId) return;
    _secondaryDeferredOpen.delete(sessionId);
    sec._backstageSeq = (sec._backstageSeq || 0) + 1;
    if (sec.mode() !== 'pty') sec.toggleMode();
    terminalCache.get(sessionId)?._codexBackstage?.showWorklog?.();
    syncBackstageButton();
    return;
  }
  if (activeSessionId !== sessionId) return;
  if (currentView !== 'pty') applyViewMode('pty');
  terminalCache.get(sessionId)?._codexBackstage?.showWorklog?.();
  rememberBackstageLayoutForSession(sessionId, 'pty');
  syncBackstageButton();
}
function closeSecondaryBackstage(sec) {
  if (!sec) return;
  const sid = sec.sessionId;
  if (sid) _secondaryDeferredOpen.delete(sid);
  sec._backstageSeq = (sec._backstageSeq || 0) + 1;
  if (sec.mode() === 'pty') sec.toggleMode();
  if (sid && !isWebSplitTarget(sid)) {
    syncSecondaryChannelView(sid);
    window.__hubReleaseMemberRealTerminal(sid);
  }
  syncBackstageButton();
}
// to 只由右键菜单传（用户点名的动作）；左键不传，已经开着的终端只切视图、不再请求接管。
async function openSecondaryBackstage(sec, { to = null } = {}) {
  const sid = sec?.sessionId;
  if (!sec || !sid) return { ok: false };
  if (isWebSplitTarget(sid)) {
    if (sec.mode() !== 'pty') sec.toggleMode();
    syncBackstageButton();
    return { ok: true };
  }
  const session = sessions.get(sid);
  const cls = backstageMatrix.sessionChannelClass(session);
  if (cls === 'structured') {
    const plan = backstageMatrix.backstagePlan(session, channelUi.statusFor(session), { inBackstage: false });
    if (plan.action === 'opening') { showToast(plan.title, 'info'); return { ok: false, opening: true, error: plan.title }; }
    if (plan.action === 'blocked') {
      showToast(plan.blocked, 'info');
      syncBackstageButton();
      return { ok: false, blocked: true, error: plan.blocked };
    }
    _secondaryDeferredOpen.delete(sid);
    const mySeq = (sec._backstageSeq || 0) + 1;
    sec._backstageSeq = mySeq;
    const sameReq = () => sessionSplit?.secondary?.() === sec && sec.sessionId === sid && sec._backstageSeq === mySeq;
    const stillVisible = () => sameReq() && isSecondaryPaneVisible(sec, sid);
    if (plan.action === 'open-pty' || to) {
      if (sec.mode() !== 'pty') sec.toggleMode();
      const result = await openRealTerminalFromMenu(sid, to || plan.to || 'pty-now');
      if (!result || result.ok === false) {
        if (sameReq() && sec.mode() === 'pty' && channelUi.statusFor(sessions.get(sid))?.channel === 'structured') {
          sec.toggleMode();
        }
        syncSecondaryChannelView(sid);
        syncBackstageButton();
        return { ok: false, error: result?.error || result?.message || '没能打开真实终端' };
      }
      if (!sameReq()) {
        syncSecondaryChannelView(sid);
        return { ok: false };
      }
      if (result.deferred) {
        const snap = channelUi.store?.get?.(sid);
        _secondaryDeferredOpen.set(sid, {
          sec,
          seq: mySeq,
          sawHandoff: false,
          startEpoch: Number.isFinite(snap?.epoch) ? snap.epoch : null,
          startReason: String(snap?.reason || ''),
        });
        syncSecondaryChannelView(sid);
        syncBackstageButton();
        return { ok: true, deferred: true };
      }
      const cached = terminalCache.get(sid);
      cached?._codexBackstage?.showTerminal?.();
      if (stillVisible()) {
        if (sec.mode() !== 'pty') sec.toggleMode();
        if (cached) loadGpuRenderer(cached);
        noteBackstageOpen(sid);
      }
      syncSecondaryChannelView(sid);
      syncBackstageButton();
      return { ok: true };
    }
    const chNow = channelUi.statusFor(session)?.channel;
    const cached = terminalCache.get(sid);
    if (chNow === 'pty' || chNow === 'pty-attached') cached?._codexBackstage?.showTerminal?.();
    if (sec.mode() !== 'pty') sec.toggleMode();
    if ((chNow === 'pty' || chNow === 'pty-attached') && isSecondaryPaneVisible(sec, sid) && cached) loadGpuRenderer(cached);
    syncSecondaryChannelView(sid);
    noteBackstageOpen(sid);
    syncBackstageButton();
    return { ok: true };
  }
  if (cls === 'legacy-pilot') {
    const mySeq = (sec._backstageSeq || 0) + 1;
    sec._backstageSeq = mySeq;
    const stillVisible = () => sessionSplit?.secondary?.() === sec && sec.sessionId === sid && sec._backstageSeq === mySeq && isSecondaryPaneVisible(sec, sid);
    try {
      await window.__hubEnsureMemberRealTerminal(sid);
    } catch (error) {
      showToast(require('./ipc-error-text').cleanIpcError(error), 'error');
      syncBackstageButton();
      return { ok: false, error: require('./ipc-error-text').cleanIpcError(error) };
    }
    if (!stillVisible()) {
      if (!shouldHoldSecondaryLegacyTerminal(sid)) window.__hubReleaseMemberRealTerminal(sid);
      return { ok: false };
    }
    const cached = terminalCache.get(sid);
    cached?._codexBackstage?.showTerminal?.();
    if (sec.mode() !== 'pty') sec.toggleMode();
    if (cached) loadGpuRenderer(cached);
    noteBackstageOpen(sid);
    syncBackstageButton();
    return { ok: true };
  }
  if (sec.mode() !== 'pty') sec.toggleMode();
  noteBackstageOpen(sid);
  syncBackstageButton();
  return { ok: true };
}
// 用户点「后台」= 'pty-now'（立即打开）；plan.to 是例外（失败后重开、群聊成员答完再开）。
async function openMainBackstage(sessionId) {
  if (!sessionId || activeSessionId !== sessionId) return { ok: false };
  const session = sessions.get(sessionId);
  const plan = backstageMatrix.backstagePlan(session, channelUi.statusFor(session), { inBackstage: false });
  if (plan.action === 'opening') { showToast(plan.title, 'info'); return { ok: false, opening: true, error: plan.title }; }
  if (plan.action === 'open-pty') {
    const result = await openRealTerminalFromMenu(sessionId, plan.to || 'pty-now');
    if (activeSessionId !== sessionId) return { ok: false };
    if (!result || result.ok === false) {
      if (currentView === 'pty' && channelUi.statusFor(sessions.get(sessionId))?.channel === 'structured') {
        applyViewMode('card', { remember: false });
      }
      syncBackstageButton();
      return { ok: false, error: result?.error || result?.message || '没能打开真实终端' };
    }
    if (!result.deferred) terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
    noteBackstageOpen(sessionId);
    rememberBackstageLayoutForSession(sessionId, 'pty');
    syncBackstageButton();
    return { ok: true, ...(result.deferred ? { deferred: true } : {}) };
  }
  if (plan.action === 'blocked') {
    showToast(plan.blocked, 'info');
    syncBackstageButton();
    return { ok: false, blocked: true, error: plan.blocked };
  }
  applyViewMode('pty');
  terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
  noteBackstageOpen(sessionId);
  rememberBackstageLayoutForSession(sessionId, 'pty');
  return { ok: true };
}
const _channelStateFetched = new Set();
const backstageMenu = require('./backstage-menu').createBackstageMenu({ document,
  isSplit: () => !!sessionSplit?.isBackstage(),
  onSingle: () => { sessionSplit?.leaveBackstage(); syncBackstageButton(); rememberBackstageLayoutForSession(activeSessionId, currentView === 'pty' ? 'pty' : 'card'); },
  onSplit: async () => {
    await sessionSplit.showBackstage(); syncBackstageButton(); noteBackstageOpen(activeSessionId);
    if (sessionSplit.isBackstage()) rememberBackstageLayoutForSession(activeSessionId, 'split');
  },
  onError: error => showToast((error && error.message) || '切换分屏布局失败，布局保持原样；可再试一次。', 'error'), // D34：布局切换失败只给不挡操作的报错提示
  // 结构化会话（含普通分屏副窗格）：右键「后台」的菜单包含真实终端管理与「查看工作记录」入口；其他会话返回空。
  terminalItems: () => { const s = sessions.get(focusedBackstageSessionId()); return backstageMatrix.terminalMenuItems(s, channelUi.statusFor(s)); },
  onTerminal: to => {
    const sid = focusedBackstageSessionId();
    if (!sid) return null;
    if (sessionSplit?.isSecondaryFocused()) {
      const sec = sessionSplit.secondary();
      if (sec && sec.sessionId === sid && !/^structured|^cancel|^send-now/.test(to)) {
        return openSecondaryBackstage(sec, { to });
      }
    }
    return openRealTerminalFromMenu(sid, to);
  },
  canWorklog: () => { const sid = focusedBackstageSessionId(); return backstageMatrix.sessionChannelClass(sid ? sessions.get(sid) : null) === 'structured'; },
  onWorklog: () => openStructuredWorklog(focusedBackstageSessionId()),
});
const turnSpeedDisplay = require('./turn-speed-display').createTurnSpeedDisplay(document,
  id => sessions.get(id), () => sessionSplit?.focusedId() || activeSessionId);
let sessionImmersive = null;
// CodeAgent ACP 试点：看后台时才接真实终端，离开后由主进程保温几分钟再关。
let serveTerminalSession = null;
// Claude Code、DSH 卡片试点：点「后台」时主进程把会话接力到真实终端，离开后保温 3 分钟再换回卡片。
let cardRelaySession = null;
// 真实终端冷启动的几秒盖一层过渡动画；已开着的终端不显示。
const terminalWarmup = require('./terminal-warmup').createTerminalWarmup({ document, window,
  hostFor: () => (sessionSplit?.isBackstage() && document.querySelector('.session-pane-right > .terminal-panel')) || terminalPanelEl });
function syncCardRelay(active, showing) {
  const target = backstageMatrix.legacyTerminalTargets(active, showing).cardRelay ? activeSessionId : null;
  if (target === cardRelaySession) return;
  if (cardRelaySession) void ipcRenderer.invoke('card-relay:terminal', { sessionId: cardRelaySession, action: 'detach' });
  cardRelaySession = target;
  if (!target) return;
  ipcRenderer.invoke('card-relay:terminal', { sessionId: target, action: 'attach' })
    .then(result => {
      if (result?.pending) showToast(result.message, 'info');
      else if (result && result.ok === false) {
        terminalWarmup.cancel(target);
        if (!result.notified) showToast(`打开真实终端失败：${result.message || '未知错误'}`, 'error');
      }
    })
    .catch(error => { terminalWarmup.cancel(target); showToast(`打开真实终端失败：${error.message}`, 'error'); });
}
ipcRenderer.on('card-relay-switch', (_event, { sessionId, phase, terminal } = {}) => {
  if (phase === 'start') {
    if (activeSessionId !== sessionId || activeMeetingId) return;
    _restartKeepOpen.add(sessionId);
    _xresearchRequestedSessionViews.set(sessionId, currentView);
    if (terminal) terminalWarmup.begin(sessionId);
  } else _restartKeepOpen.delete(sessionId);
});
function syncServeTerminal() {
  const active = activeSessionId && sessions.get(activeSessionId);
  const showing = !currentAppToolbarView() && (currentView === 'pty' || !!sessionSplit?.isBackstage());
  if (terminalWarmup.activeSession() && (!showing || terminalWarmup.activeSession() !== activeSessionId)) terminalWarmup.cancel();
  syncCardRelay(active, showing);
  const target = backstageMatrix.legacyTerminalTargets(active, showing).serveTerminal ? activeSessionId : null;
  if (target === serveTerminalSession) return;
  if (serveTerminalSession) void ipcRenderer.invoke('codeagent-serve:terminal', { sessionId: serveTerminalSession, action: 'detach' });
  serveTerminalSession = target;
  if (!target) return;
  const terminal = terminalCache.get(target)?.terminal;
  terminalWarmup.begin(target);
  ipcRenderer.invoke('codeagent-serve:terminal', { sessionId: target, action: 'attach', cols: terminal?.cols, rows: terminal?.rows })
    .then(result => {
      if (result?.reused || !result?.ok) terminalWarmup.cancel(target);
      if (!result?.ok) terminal?.write(result?.notice ? `\r\n${result.message}\r\n` : `\r\n终端连接失败：${result?.message || '未知错误'}\r\n`);
    })
    .catch(error => { terminalWarmup.cancel(target); terminal?.write(`\r\n终端连接失败：${error.message}\r\n`); });
}

function syncBackstageButton(visible = !currentAppToolbarView() && !!activeSessionId) {
  { const surface = getReadingSurface();
    // 全屏只给会话用：主页和其他整页面板不显示这个按钮。
    sessionImmersive?.sync(!!getFocusedSessionId() && (surface === terminalPanelEl || !!surface?.classList.contains('split-secondary'))); }
  if (!backstageButton) return;
  const mode = sessionSplit?.isSecondaryFocused() && typeof sessionSplit.secondary()?.mode === 'function' ? sessionSplit.secondary().mode() : currentView;
  backstageButton.hidden = !visible;
  backstageButton.setAttribute('aria-pressed', String(mode === 'pty'));
  // 结构化会话（含普通分屏副窗格）：按钮文案保持「后台」，提示与小圆点跟着当前焦点窗格会话走；其他会话与原来一样。
  const focusedBackstageId = focusedBackstageSessionId();
  const planSession = focusedBackstageId ? sessions.get(focusedBackstageId) : null;
  const structuredPlan = backstageMatrix.sessionChannelClass(planSession) === 'structured';
  const plan = backstageMatrix.backstagePlan(planSession, channelUi.statusFor(planSession, { runtime: planSession ? deriveSessionRuntimeStatus(planSession, { isRunning: isSessionCardWorking(planSession) }) : null }), { inBackstage: mode === 'pty' });
  const backstageTip = structuredPlan ? plan.title : (mode === 'pty' ? '返回卡片视图' : '立即打开真实终端');
  if (backstageButton.hasAttribute('data-hub-tip') && !backstageButton.hasAttribute('title')) backstageButton.setAttribute('data-hub-tip', backstageTip);
  else backstageButton.title = backstageTip;
  // 按钮文字只在结构化会话改写；其他会话恢复成原有文字（含英文界面的译文），不写死中文。
  const backstageLabel = backstageButton.querySelector('span');
  if (backstageLabel && structuredPlan) {
    if (!Object.hasOwn(backstageLabel.dataset, 'originalLabel')) backstageLabel.dataset.originalLabel = backstageLabel.textContent;
    const wantLabel = plan.label || backstageLabel.dataset.originalLabel;
    if (backstageLabel.textContent !== wantLabel) backstageLabel.textContent = wantLabel;
  } else if (backstageLabel && Object.hasOwn(backstageLabel.dataset, 'originalLabel')) {
    backstageLabel.textContent = backstageLabel.dataset.originalLabel;
    delete backstageLabel.dataset.originalLabel;
  }
  // 持续静默才显示后台按钮上的小圆点。
  backstageButton.classList.toggle('has-channel-dot', structuredPlan && visible && mode !== 'pty'
    && channelUi.statusFor(planSession, { runtime: deriveSessionRuntimeStatus(planSession, { isRunning: isSessionCardWorking(planSession) }) }).backstageDot);
  codeagentCardHint?.sync({ session: planSession, view: mode, visible });
  syncFallbackNotice(visible); // 跟着这里的 visible 走（syncBackstageButton(false) 时收起，复审 r3 P2-2）
  backstageMenu.sync(visible);
  syncServeTerminal();
  turnSpeedDisplay.paint(visible);
  reportChannelView();
}

const appToolbarEl = document.getElementById('app-toolbar');

// 面板 → 视图名。预览面板之类的附属层不参与，只看主区那几块。
const APP_TOOLBAR_VIEWS = [
  { id: 'xresearch-panel', label: '投研' },
  { id: 'study-panel', label: '学习' },
  { id: 'progress-panel', label: '进展' },
  { id: 'writing-panel', label: '写作' },
  { id: 'rules-panel', label: '规则' },
  { id: 'company-rooms-page', label: '会议室' },
  { id: 'meeting-room-panel', label: '群聊' },
];

function getReadingSurface() {
  // Detached full-page tabs are above the session stage. Keep their mounted
  // controls and content instead of copying them into a fullscreen shell.
  for (const id of ['team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'skill-plaza-page', 'web-workspace-page', 'welink-blackboard-page', 'cloud-page', 'assistant-page', 'wireless-page', 'account-page', 'hub-workspace', 'memo-panel', ...APP_TOOLBAR_VIEWS.map(v => v.id)]) {
    const panel = document.getElementById(id);
    if (panelIsVisible(panel)) return panel;
  }
  return sessionSplit?.isSecondaryFocused() ? document.querySelector('.split-secondary') : terminalPanelEl;
}
function getReadingIdentity() {
  const surface = getReadingSurface();
  return surface === terminalPanelEl || surface?.classList.contains('split-secondary')
    ? getFocusedSessionId() || 'home' : surface?.id;
}

// 面板是否在屏幕上：hidden / display:none 直接判否，其余按实际排版判断
// （study / ran 的骨架是脚本自建的空 div）。面板和上层元素的属性都没变时沿用
// 上次结论，切换会话时不再反复强制重算样式。函数声明保留提升，启动早期也能调用。
function panelIsVisible(el) {
  panelIsVisible.check ||= require('./panel-visibility').createPanelVisibility({ win: window });
  return panelIsVisible.check(el);
}

// 非会话视图：面包屑只写视图名，动作区整块收起来 —— 文件 / 记忆 / ⋯ / 关闭会话
// 这四个动作全都是对「某一个会话」做的，主页上没有会话可做。
function paintAppToolbarForView(label) {
  if (label !== '助理') window.__assistantHide?.();
  if (label !== '无线') window.__wirelessHide?.();
  if (label !== '云端') window.__cloudHide?.();
  if (label !== '团队') window.__teamHide?.();
  if (label !== '分身') window.__avatarHide?.();
  if (label !== '员工助手') window.__weclawHide?.();
  if (label !== 'WeLink') window.__welinkBlackboardHide?.();
  if (label !== '轻舟') window.__qingzhouHide?.();
  if (label !== '技能广场') window.__skillPlazaHide?.();
  if (label !== 'AI 网页') { window.__webSessionHide?.(); window.__webWorkspaceHide?.(); }
  if (label !== '网页圆桌') window.__webRoundtableHide?.();
  if (!toolbarCrumbEl || !toolbarActionsEl) return;
  toolbarCrumbEl.dataset.mode = 'view';
  toolbarCrumbEl.title = '';
  toolbarActionsEl.replaceChildren();
  toolbarActionsEl.hidden = true;
  syncBackstageButton(false);
  const researchVersion = label === '投研' ? (window.__xresearchVersionInfo || {}) : null;
  const signature = 'view:' + label + (researchVersion ? JSON.stringify(researchVersion) : '');
  if (toolbarCrumbEl.dataset.signature === signature) return;
  toolbarCrumbEl.dataset.signature = signature;
  require('./crumb-workspace-menu').closeCrumbWorkspaceMenu(); // 标题栏重建前收起工作目录菜单，不留指向旧会话的浮层
  toolbarCrumbEl.replaceChildren();
  const name = document.createElement('span');
  name.className = 'crumb-view-name';
  name.textContent = label;
  toolbarCrumbEl.appendChild(name);
  if (researchVersion) {
    const version = document.createElement('button');
    version.type = 'button';
    version.className = 'cx-ui-version';
    version.textContent = researchVersion.loaded ? 'UI ' + researchVersion.loaded : '版本待确认';
    if (researchVersion.available && researchVersion.available !== researchVersion.loaded) {
      version.textContent += ' · 更新至 ' + researchVersion.available;
    }
    version.title = '点击刷新投研页面，保留当前栏目。' + (researchVersion.error || '');
    version.setAttribute('aria-label', version.textContent + '，点击刷新投研页面');
    version.addEventListener('click', () => window.__xresearchRefresh?.());
    toolbarCrumbEl.appendChild(version);
  }
}

// 会话视图。下面这一整段就是 T2 的舞台头部原样搬上来的：面包屑三段 + 状态点、
// ⋯ 溢出菜单、文件 / 记忆 / ⋯ / 关闭四个动作。改的只是「填进哪两个常驻节点」。
function paintAppToolbarForSession(sessionId, session, cached) {
  if (!toolbarCrumbEl || !toolbarActionsEl) return;
  syncBackstageButton(true);
  toolbarCrumbEl.dataset.signature = 'session:' + sessionId;
  // T2 冷杉 v2 · 面包屑：头部只回答「我在哪、看什么、能做什么」。
  // 工作区 › 会话标题 + 6px 状态点，整条 hover 给完整 cwd。
  const crumb = toolbarCrumbEl;
  // 切会话：先收起上一个会话的工作目录菜单；同一会话重画（频繁）保留菜单，下面 paintCrumbWorkspace 转挂到新按钮。
  require('./crumb-workspace-menu').closeCrumbWorkspaceMenu({ keepKey: sessionId });
  crumb.replaceChildren();
  crumb.dataset.mode = 'session';
  crumb.title = session.cwd || '';

  const workspaceBtn = document.createElement('button');
  workspaceBtn.type = 'button';
  workspaceBtn.className = 'crumb-workspace';
  paintCrumbWorkspace(workspaceBtn, session);

  const crumbSep = document.createElement('span');
  crumbSep.className = 'crumb-sep';
  crumbSep.textContent = '›';
  crumbSep.setAttribute('aria-hidden', 'true');

  const titleSpan = document.createElement('span');
  titleSpan.className = 'terminal-title';
  titleSpan.textContent = session.title;
  // title 属性刻意留空：HTML tooltip 会往上找祖先，空着才轮得到 .terminal-crumb
  // 那条「完整 cwd」。重命名这件事改用 aria-label + hover 虚下划线表达。
  const titleReadOnly = session.readOnly;
  titleSpan.setAttribute('aria-label', titleReadOnly ? '同步查看会话' : `${session.title} · 点击重命名`);
  if (titleReadOnly) titleSpan.classList.add('is-readonly');
  if (!titleReadOnly) require('./name-editor').bindInlineNameEditor({
    element: titleSpan, document,
    getName: () => sessions.get(sessionId)?.title || session.title,
    save: title => sessionRenamer.rename(sessionId, title),
    notify: message => showToast(message, 'warning'),
    onError: message => showToast(message, 'error'),
  });

  // 状态点：runtime truth 的四色（绿 / 琥珀 / 红 / 灰），title 给 runtimeLabel。
  const statusDot = document.createElement('span');
  statusDot.className = 'terminal-crumb-dot';
  statusDot.setAttribute('role', 'status');
  statusDot.setAttribute('aria-live', 'polite');
  statusDot.setAttribute('aria-atomic', 'false');
  paintTerminalRuntimeStatus(statusDot, session);

  crumb.append(workspaceBtn, crumbSep, titleSpan, statusDot);
  // 同步查看的会话没有输入栏，别处看不到 Agent 和模型，只有它仍写在标题后面。
  if (session.readOnly) { const info = document.createElement('span'); info.className = 'crumb-session-info'; info.dataset.sessionId = sessionId; crumb.append(info); }
  // Agent、模型和用的哪个号 2026-12-22 起不在顶栏写，跟着会话写在输入框旁（composerAgentTag、composerRouteTag）。
  paintComposerRoutes();
  paintCrumbBridge(sessionId);
  paintCrumbTeammateVisitor(session);

  // 「问一下」「后台」「文件夹」挪到输入框下方工具行（dockSessionControls）。动作区留给其他模块按需挂按钮。
  const headerActions = toolbarActionsEl;
  headerActions.replaceChildren();
  headerActions.hidden = false;
  window.__assistantSync?.(session);
  dockSessionControls(sessionId);
}

// 「问一下」「后台 ⌄」「文件夹」全局各一个，切会话时搬进当前会话输入框的工具行（「技能」后面），行为不变。
const composerSessionActions = document.createElement('div');
composerSessionActions.className = 'composer-session-actions';
const composerFilesBtn = document.createElement('button');
composerFilesBtn.type = 'button';
composerFilesBtn.className = 'btn-zoom composer-files-btn btn-file-manager-toggle';
composerFilesBtn.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.4A1.4 1.4 0 0 1 3.2 3h3l1.3 1.4h5.3a1.4 1.4 0 0 1 1.4 1.4v6a1.4 1.4 0 0 1-1.4 1.4H3.2a1.4 1.4 0 0 1-1.4-1.4Z"/><path d="M5 7.2h6M5 9.5h4"/></svg><span class="composer-files-label">产物</span>';
function paintComposerFilesBtn(session) {
  const cwd = String(session && session.cwd || '');
  composerFilesBtn.dataset.sessionId = session ? session.id : '';
  composerFilesBtn.dataset.root = cwd;
  composerFilesBtn.disabled = !cwd;
  // #1685：图标旁带「产物」二字，悬停说明讲清这里能找到 AI 生成的文档和文件。
  composerFilesBtn.title = cwd ? `产物：打开这个会话的工作目录，查看 AI 生成的文档和文件 · ${cwd}` : '当前会话没有工作目录';
  composerFilesBtn.setAttribute('aria-label', cwd ? '产物：打开这个会话的工作目录，查看 AI 生成的文档和文件' : '当前会话没有工作目录');
  const open = !!(cwd && fileManagerPanel && fileManagerPanel.isOpenFor(cwd));
  composerFilesBtn.classList.toggle('active', open);
  composerFilesBtn.setAttribute('aria-pressed', String(open));
}
composerFilesBtn.addEventListener('click', () => {
  const session = sessions.get(composerFilesBtn.dataset.sessionId || '');
  if (!session || !session.cwd) return;
  // 点下去先有可见变化；面板打开或收起后由文件管理的 syncToggleButtons 落到最终按下态。
  composerFilesBtn.classList.add('is-busy');
  Promise.resolve().then(() => openSessionFilePanel(session))
    .catch(error => showToast(`文件管理打开失败：${String(error && error.message || error)}`, 'error'))
    .finally(() => { composerFilesBtn.classList.remove('is-busy'); paintComposerFilesBtn(sessions.get(session.id) || session); });
});
// 工具行放不下时（如文件管理一开主区变窄），「问一下」「后台」收成只有图标，免得挤出横向滚动。
function fitComposerSessionActions() {
  const row = composerSessionActions.parentNode;
  if (!row || !row.isConnected) return;
  composerSessionActions.classList.remove('is-compact');
  if (row.scrollWidth > row.clientWidth + 1) composerSessionActions.classList.add('is-compact');
}
const composerRowObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fitComposerSessionActions()) : null;
let composerObservedRow = null;
const dockedControls = new Map();
function dockedControl(key, selector) {
  const found = document.querySelector(selector);
  if (found) dockedControls.set(key, found);
  return dockedControls.get(key) || null;
}
// 「后台」原来在顶栏的位置：聚焦的窗格没有输入框（只读、群聊成员等）时放回这里，不让它跟着别的窗格的输入框走。
const backstageHome = (() => { const el = document.getElementById('backstage-control'); return el ? { parent: el.parentNode, next: el.nextSibling } : null; })();
// 「问一下」「排障反馈」各自只在顶栏动作区有子节点增减时才重新判断显隐；动作区现在常是空的，清空它不产生变化记录，
// 所以切会话、搬按钮后主动让它们按当前聚焦的会话再判断一次（显隐、旧会话的抽屉收起）。
function syncSessionActionModules() {
  const visible = !!(sessionSplit?.focusedId() || activeSessionId) && !currentAppToolbarView();
  try { window.__askAsideUi?.sync(visible); } catch (error) { console.warn('[ask-aside] sync failed:', error && error.message); }
  try { window.__troubleshootFeedbackUi?.sync(visible); } catch (error) { console.warn('[troubleshoot-feedback] sync failed:', error && error.message); }
}
// 2026-12-09：「文件」旁边加「只看回答」，只显示提问和回答（白色卡片），思考、进展、工具、文件改动都藏起来；再点恢复。
let composerAnswersOnlyBtn = null;
try { composerAnswersOnlyBtn = require('./answers-only-view').mountAnswersOnlyView(window)?.button || null; }
catch (error) { console.warn('[answers-only] 未加载：', error.message); }
function dockSessionControls(sessionId) {
  const bar = [...document.querySelectorAll('.floating-input-bar')].find(el => el.dataset.sessionId === sessionId && el.isConnected);
  const tuning = bar && bar.querySelector('.composer-tuning-controls');
  if (!tuning) {
    // 聚焦的会话没有输入框：工具行整组摘下（文件夹不能再指向别的会话），「后台」回顶栏原位，「问一下」由它自己的模块挂回顶栏。
    const backstage = dockedControl('backstage', '#backstage-control');
    if (backstage && backstageHome?.parent && backstage.parentNode !== backstageHome.parent) {
      backstageHome.parent.insertBefore(backstage, backstageHome.next && backstageHome.next.parentNode === backstageHome.parent ? backstageHome.next : null);
    }
    composerSessionActions.remove();
    paintComposerFilesBtn(null);
    syncSessionActionModules();
    return;
  }
  if (composerSessionActions.parentNode !== tuning) tuning.append(composerSessionActions);
  // 记住元素本身：切会话时旧输入框整块被清掉，元素跟着脱离文档，再用 querySelector 就找不到了。
  const controls = [window.__askAsideUi?.button || dockedControl('ask', '.ask-entry'), dockedControl('backstage', '#backstage-control'), composerFilesBtn, composerAnswersOnlyBtn].filter(Boolean);
  controls.forEach((el, i) => { if (composerSessionActions.children[i] !== el) composerSessionActions.insertBefore(el, composerSessionActions.children[i] || null); });
  paintComposerFilesBtn(sessions.get(sessionId));
  if (composerRowObserver && composerObservedRow !== tuning) { composerRowObserver.disconnect(); composerRowObserver.observe(tuning); composerObservedRow = tuning; }
  syncSessionActionModules();
  fitComposerSessionActions();
}

// 公司版：标题栏写这个会话的模型、线路和号（renderer/company-route-view.js），例如「GLM-5.2-WX · 公司模型 · 号 2」。
const companyRouteView = require('./company-route-view');
// 没有输入栏的会话（同步查看、账号锁定）用的一行：Agent · 模型 · 哪个号。
function sessionInfoText(session) {
  if (!session) return '';
  const agent = require('../core/ai-kinds').getAgentLabel(require('../core/session-capabilities').runtimeKindForSession(session) || session.kind);
  return [agent, session.currentModel?.displayName || session.currentModel?.id || '', companyRouteView.routeInfo(session)?.who || '', companyRouteView.routeInfo(session)?.queue || ''].filter(Boolean).join(' · ');
}
function paintComposerRoutes() {
  for (const el of document.querySelectorAll('.crumb-session-info, .alb-info, .composer-collapsed-info')) {
    const text = sessionInfoText(sessions.get(el.dataset.sessionId));
    if (el.textContent !== text) el.textContent = text;
    // 终端视图收起时只剩一个悬浮小按钮，不铺文字，悬停可看。
    const expand = el.classList.contains('composer-collapsed-info') && el.nextElementSibling;
    if (expand) { const tip = expand.textContent + '\n' + text; if (expand.title !== tip) expand.title = tip; }
  }
  // 双屏时两个输入框都在页面上，各写各的。
  for (const tag of document.querySelectorAll('.composer-route')) {
    const info = companyRouteView.routeInfo(sessions.get(tag.dataset.sessionId)), text = info?.who || '';
    if (tag.hidden !== !text) tag.hidden = !text;
    if (tag.dataset.rawLabel !== text) { tag.dataset.rawLabel = text; tag.textContent = text; }
    if (info && tag.title !== info.title) tag.title = info.title;
  }
}
// API 网关排队提示的秒数本地每秒往上数（只在有会话排队时跑；窗口隐藏时定时器撤掉，包5#1）。
require('./visible-interval.js').visibleInterval(() => {
  try {
    if (!companyRouteView.anyGatewayWaiting()) return;
    paintComposerRoutes();
    scheduleFloatingBarState();
  } catch { /* 只影响显示 */ }
}, 1000, { label: 'gateway-wait' });
try {
  if (require('../core/distribution').target === 'company') {
    ipcRenderer.on('company-proxy:status', (_event, status) => { companyRouteView.updateStatus(status); });
    ipcRenderer.invoke('company-proxy:status').then(r => companyRouteView.updateStatus(r && r.proxy)).catch(() => {});
    // 反代给会话分了号（第一次回答后才知道）时，侧栏额度跟着改显示那个号（2026-11-12）。
    companyRouteView.onChange(() => { renderSessionList(); paintComposerRoutes(); scheduleAppToolbarRefresh(); window.codeagentQuotaPanel?.render?.(); window.codeagentQuotaBar?.render?.(); });
  }
} catch { /* 只影响显示 */ }

function paintCrumbBridge(sessionId) {
  if (!toolbarCrumbEl || toolbarCrumbEl.dataset.signature !== 'session:' + sessionId) return;
  window._bridgeThreads?.ensureHistory?.(sessionId);
  let badge = null;
  try { badge = window._bridgeThreads?.badge(sessionId) || null; } catch { badge = null; }
  let chip = toolbarCrumbEl.querySelector('.crumb-bridge');
  let peer = toolbarCrumbEl.querySelector('.crumb-bridge-peer');
  if (!badge) { chip?.remove(); peer?.remove(); return; }
  if (!chip) {
    chip = document.createElement('button');
    chip.type = 'button';
    chip.addEventListener('click', () => window._bridgeThreads?.openHistory?.(sessionId));
    chip.className = 'bt-badge crumb-bridge';
    toolbarCrumbEl.appendChild(chip);
  }
  chip.dataset.state = badge.state || '';
  chip.dataset.role = badge.role || '';
  chip.textContent = badge.chip;
  const lines = Array.isArray(badge.lines) && badge.lines.length ? '\n' + badge.lines.join('\n') : '';
  chip.title = badge.sub + (badge.pin ? ' · ' + badge.pin : '') + lines + '\n点击查看交互历史';
  chip.setAttribute('aria-label', badge.chip + '，查看交互历史');
  if (!badge.peer) { peer?.remove(); return; }
  if (!peer) {
    peer = document.createElement('span');
    peer.className = 'crumb-bridge-peer';
    chip.after(peer);
  }
  peer.textContent = badge.peer;
  peer.title = (badge.lines || [badge.peer]).join('\n');
}
document.addEventListener('bridge-threads-updated', () => {
  const id = (toolbarCrumbEl?.dataset.signature || '').replace(/^session:/, '');
  if (id && toolbarCrumbEl.dataset.signature.startsWith('session:')) paintCrumbBridge(id);
});

function paintCrumbTeammateVisitor(session) {
  if (!toolbarCrumbEl || !session) return;
  let chip = toolbarCrumbEl.querySelector('.crumb-visitor');
  let stop = toolbarCrumbEl.querySelector('.crumb-visitor-stop');
  if (session.purpose !== 'teammate-visitor') { chip?.remove(); stop?.remove(); return; }
  const isFull = session.visitorAccess === 'full';
  if (!chip) {
    chip = document.createElement('span');
    chip.className = 'crumb-visitor';
    toolbarCrumbEl.appendChild(chip);
  }
  chip.classList.toggle('full', isFull);
  chip.textContent = isFull ? '队友来访 · 全开' : '队友来访 · 只读';
  chip.title = isFull
    ? '这是队友来访会话（全开权限：可读写文件与执行命令），不能使用 hub 命令'
    : '这是队友来访会话（只读权限：仅可读分身目录内文件），不能使用 hub 命令';
  if (session.status !== 'dormant' && session.status !== 'exited') {
    if (!stop) {
      stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'crumb-visitor-stop';
      stop.textContent = '停止来访';
      stop.title = '立即停止这个来访会话并撤销本轮答复';
      stop.addEventListener('click', async e => {
        e.stopPropagation();
        const targetId = stop.dataset.sessionId;
        if (!targetId) return;
        stop.disabled = true;
        try {
          const r = await ipcRenderer.invoke('teammates:stop-visitor', { sessionId: targetId });
          if (r && r.ok === false) showToast('停止来访失败：' + (r.error || '原因未知'), 'error');
          else showToast('已停止队友来访会话', 'info');
        } catch (err) {
          showToast('停止来访失败：' + (err && err.message ? err.message : '原因未知'), 'error');
        } finally {
          stop.disabled = false;
        }
      });
      toolbarCrumbEl.appendChild(stop);
    }
    stop.dataset.sessionId = session.id;
  } else {
    stop?.remove();
  }
}

function currentAppToolbarView() {
  for (const [id, label] of [['web-session-panel', 'AI 网页'], ['web-workspace-page', 'AI 网页'], ['web-roundtable-panel', '网页圆桌'], ['team-page', '团队'], ['avatar-page', '分身'], ['weclaw-page', '员工助手'], ['qingzhou-page', '轻舟'], ['skill-plaza-page', '技能广场'], ['welink-blackboard-page', 'WeLink'], ['cloud-page', '云端'], ['assistant-page', '助理'], ['wireless-page', '无线'], ['account-page', '账号'], ['hub-workspace', '资源与回顾'], ['memo-panel', '速记']]) {
    if (panelIsVisible(document.getElementById(id))) return label;
  }
  for (const view of APP_TOOLBAR_VIEWS) {
    if (panelIsVisible(document.getElementById(view.id))) return view.label;
  }
  if (terminalPanelEl && terminalPanelEl.classList.contains('home-active')) return '主页';
  return null;
}

// 工具栏的唯一入口：先看是不是某个非会话视图，不是才当会话视图画。
function refreshAppToolbar() {
  if (!toolbarCrumbEl) return;
  sessionSplit?.sync();
  const viewLabel = currentAppToolbarView();
  window.__paperLayout?.sync(viewLabel);
  if (viewLabel) { paintAppToolbarForView(viewLabel); return; }
  const rawFocusedId = sessionSplit?.focusedId() || activeSessionId;
  const focusedId = (typeof rawFocusedId === 'string' && (rawFocusedId.startsWith('web:') || rawFocusedId.startsWith('wrt:'))) ? activeSessionId : rawFocusedId;
  const session = focusedId ? sessions.get(focusedId) : null;
  const cached = focusedId ? terminalCache.get(focusedId) : null;
  // 会话还没建好终端时不硬画一个半成品头部，按主页处理，等 showTerminal 补上。
  if (!session || !cached) { paintAppToolbarForView('主页'); return; }
  paintAppToolbarForSession(focusedId, session, cached);
}

let _appToolbarRefreshRaf = null;
window.addEventListener('xresearch-version-changed', scheduleAppToolbarRefresh);
function scheduleAppToolbarRefresh() {
  if (_appToolbarRefreshRaf) return;
  _appToolbarRefreshRaf = requestAnimationFrame(() => {
    _appToolbarRefreshRaf = null;
    try { refreshAppToolbar(); } catch (error) {
      console.warn('[app-toolbar] refresh failed:', error && error.message);
    }
  });
}

// 面板的 display / class 一变就重算。合并到一帧里：切视图那一瞬间几块面板会
// 连着改好几次属性，不合并等于同一帧内重画七八遍。
if (typeof MutationObserver === 'function') {
  const _appToolbarObserver = new MutationObserver(scheduleAppToolbarRefresh);
  for (const el of [terminalPanelEl, ...APP_TOOLBAR_VIEWS.map(v => document.getElementById(v.id))]) {
    if (el) _appToolbarObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
  }
  // These tabs mount outside app-body. Watch only their own visibility, never
  // streamed text or every descendant mutation.
  const watchReadingTabs = () => {
    for (const id of ['web-workspace-page', 'team-page', 'avatar-page', 'weclaw-page', 'qingzhou-page', 'welink-blackboard-page', 'cloud-page', 'assistant-page', 'wireless-page', 'account-page', 'hub-workspace', 'memo-panel']) {
      const el = document.getElementById(id);
      if (el) _appToolbarObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
    }
    scheduleAppToolbarRefresh();
  };
  new MutationObserver(watchReadingTabs).observe(document.body, { childList: true });
  watchReadingTabs();
}

// Header logo opens another independent Hub process, like the taskbar task.
const btnNewHub = document.getElementById('btn-new-hub');
btnNewHub.addEventListener('click', async (event) => {
  if (btnNewHub.disabled || event.detail > 1) return;
  btnNewHub.disabled = true;
  btnNewHub.setAttribute('aria-busy', 'true');
  try {
    await ipcRenderer.invoke('hub:new-instance');
  } catch (error) {
    console.error('[hub-instance] launch failed:', error);
    showToast(`新建 AI Hub 失败：${(error && error.message) || error || '未知原因'}。可再点一次左上角图标重试。`, 'error'); // D35：不弹模态
  } finally {
    btnNewHub.disabled = false;
    btnNewHub.removeAttribute('aria-busy');
  }
});

// 双击工具栏空白处最大化 / 还原。控件上的双击不改变窗口大小。
if (appToolbarEl) {
  appToolbarEl.addEventListener('dblclick', (event) => {
    if (event.target.closest('button, a, input, select, .terminal-crumb, .view-toggle')) return;
    void ipcRenderer.invoke('hub:toggle-maximize').catch(() => {});
  });
}

// 窗口按钮区的底色 / 符号色跟着皮肤走。颜色在这里读**当前皮肤真实算出来的值**
// 再发给主进程，主进程不另存一份调色板 —— 否则加一套皮肤要改两个地方，
// 而那两个地方没有任何机制保证它们一致。
function syncTitleBarOverlayColors() {
  try {
    const probe = getComputedStyle(document.documentElement);
    const pick = (...names) => {
      for (const name of names) {
        const value = String(probe.getPropertyValue(name) || '').trim();
        if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return value;
      }
      return '';
    };
    // 公司版：窗口三个按钮的底色取标题栏实际画出来的颜色（浮岛灰画布），不再是白色面板色，三个按钮和标题栏连成一片
    const toolbar = document.documentElement.dataset.hwShell ? document.getElementById('app-toolbar') : null;
    const hex = css => {
      const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(String(css || ''));
      let rgb = m && !(m[4] !== undefined && Number(m[4]) < 1) ? [m[1], m[2], m[3]] : null;
      // 深色主题的画布是 color-mix 算出来的，计算值写成 color(srgb …)：画到 1 像素画布上再读回 RGB
      if (!rgb && css && !/^rgba\(.*,\s*0\)$/.test(css)) {
        try {
          const ctx = document.createElement('canvas').getContext('2d');
          ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1);
          const d = ctx.getImageData(0, 0, 1, 1).data;
          if (d[3] === 255) rgb = [d[0], d[1], d[2]];
        } catch { rgb = null; }
      }
      return rgb ? '#' + rgb.map(v => Number(v).toString(16).padStart(2, '0')).join('') : '';
    };
    const painted = toolbar ? getComputedStyle(toolbar) : null;
    ipcRenderer.send('hub:titlebar-overlay', {
      color: hex(painted?.backgroundColor) || pick('--surface-raised', '--bg-secondary'),
      symbolColor: pick('--fg-muted', '--text-secondary'),
    });
  } catch (error) {
    console.warn('[app-toolbar] titlebar overlay sync failed:', error && error.message);
  }
}

if (typeof MutationObserver === 'function') {
  // theme-controller.js 只负责把 data-theme 写到 <html> 上（本轮不能改它），
  // 所以这里盯那个属性，而不是去它内部挂回调。
  new MutationObserver(syncTitleBarOverlayColors)
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}

// 原生标题栏逃生口：渲染进程开着 nodeIntegration，直接读同一个 env 就够了，
// 不必为一个布尔值再走一趟 IPC。
if (process && process.env && process.env.CLAUDE_HUB_NATIVE_TITLEBAR === '1') {
  appContainerEl.classList.add('native-titlebar');
}

// 最大化状态由主进程给（渲染层自己量不准：窗口比屏幕大出的那一圈在页面坐标里
// 是看不见的）。补偿量落在 CSS 变量上，量出来不需要补时它就是 0。
ipcRenderer.on('hub:window-state', (_event, state) => {
  const maximized = !!(state && state.maximized);
  appContainerEl.classList.toggle('window-maximized', maximized);
  const versionEl = document.getElementById('hub-version');
  versionEl.textContent = state?.version ? 'v' + state.version : '';
  // 公司版标题栏（2026-11-29 方案 B）显示成「● 5.6.157」：样式用 data-ver 画，文字本身保留 v 前缀（升级验收按它判断版本）
  versionEl.dataset.ver = state?.version || '';
  document.getElementById('hub-pid').textContent = Number.isInteger(state?.pid) ? 'PID: ' + state.pid : '';
});
ipcRenderer.on('codex-focus-session', (_event, payload = {}) => {
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : '';
  if (sessionId && sessions.has(sessionId)) void selectSession(sessionId, { forceScrollBottom:true });
});

// 系统窗口按钮到底占多宽，Windows 自己最清楚：WCO 报得出就用真值，
// 用户改过系统缩放或将来按钮数量变了都不用回来改常量。
// 但只认「像那么回事」的数：CDP 改过设备尺寸时窗口坐标和页面坐标不是一回事，
// 算出来会是 376 这种离谱值 —— 宁可用回默认的 138px，也不要一条测出来的布局
// 和用户看到的不是同一个。
function syncWindowControlsWidth() {
  const wco = typeof navigator !== 'undefined' ? navigator.windowControlsOverlay : null;
  if (!wco || !wco.visible || typeof wco.getTitlebarAreaRect !== 'function') return;
  const rect = wco.getTitlebarAreaRect();
  const width = Math.round(window.innerWidth - rect.width - rect.x);
  if (!Number.isFinite(width) || width < 100 || width > 220) return;
  appContainerEl.style.setProperty('--app-window-controls-w', `${width}px`);
}
if (typeof navigator !== 'undefined' && navigator.windowControlsOverlay
    && typeof navigator.windowControlsOverlay.addEventListener === 'function') {
  navigator.windowControlsOverlay.addEventListener('geometrychange', syncWindowControlsWidth);
}
syncWindowControlsWidth();
syncTitleBarOverlayColors();
// 公司版：标题栏左侧的品牌区和下面「左栏 + 会话栏」一样宽，面包屑正好从主区左边缘开始（方案 B）
if (document.documentElement.dataset.hwShell && typeof ResizeObserver === 'function') {
  const toolbar = document.getElementById('app-toolbar');
  const syncMainLeft = () => {
    const side = document.getElementById('session-sidebar'), rail = document.getElementById('scene-rail');
    const sideRect = side && side.offsetParent ? side.getBoundingClientRect() : null;
    const edge = sideRect && sideRect.width ? sideRect.right : rail ? rail.getBoundingClientRect().right : 0;
    const left = Math.max(0, Math.round(edge + 8 - (toolbar?.getBoundingClientRect().left || 0)));
    if (toolbar && left) toolbar.style.setProperty('--hw-main-left', left + 'px');
  };
  const ro = new ResizeObserver(syncMainLeft);
  for (const id of ['session-sidebar', 'scene-rail']) { const el = document.getElementById(id); if (el) ro.observe(el); }
  setTimeout(() => { syncMainLeft(); syncTitleBarOverlayColors(); }, 1500);
}
scheduleAppToolbarRefresh();

// 唤醒完成、即将重建这个会话的卡片与输入栏：把唤醒期间正在打的字存成草稿，并让下一次 showTerminal 保留排队气泡
// （session-created 的各条分支、IPC 回包先于推送时 resumeDormantSession 里的 selectSession 都经过这里；审查 r1 P1-5）。
const _wakeKeepOptimistic = new Set();
function preserveWakeComposer(sessionId) {
  const box = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === sessionId)?.querySelector('.floating-input-box');
  if (box) { try { saveFloatingInputDraft(sessionId, box); } catch { /* 存不了草稿也不挡唤醒 */ } }
  _wakeKeepOptimistic.add(sessionId);
  // 唤醒完成时输入栏会重建：用户正在这个输入框里打字，就把光标还给重建后的新输入框（放在末尾），
  // 否则接下来的按键（含回车发送）落到页面上丢掉（197 冒烟：点开休眠会话立刻打字回车，消息没发出去）。
  // 重建时同步把光标放进新输入框（showTerminal 里），不留空档；之后再补一次，防重建被推迟。
  if (box && document.activeElement === box) { _wakeRefocus.add(sessionId); setTimeout(() => focusSessionComposer(sessionId), 0); }
}
const _wakeRefocus = new Set();
// 卡片后台没起来、原地改用终端方式：切换途中用户多半正在打字，输入栏原样留着；新终端挂上的同一刻才换成新输入栏
//（renderer/composer-handover.js）。以前先拆掉输入栏等新终端，空档里的按键全部丢失，光标也不回来。
const composerHandover = require('./composer-handover').createComposerHandover({ document, window });
function holdComposerForFallback(sessionId) {
  if (currentView !== 'card' || activeSessionId !== sessionId || activeMeetingId || _restartKeepOpen.has(sessionId)
      || isAccountLocked(sessionId) || terminalPanelEl.classList.contains('home-active')) return false;
  return composerHandover.hold(sessionId, terminalPanelEl.querySelector('.floating-input-bar'));
}
const heldComposerOnScreen = id => composerHandover.isHeld(id, 15000) && wakeSurface.isWaking(id)
  && terminalPanelEl.querySelector('.floating-input-bar')?.dataset.sessionId === id;
// 切换途中用户已走开：旧终端不留着，下次打开（含放进右屏）按新终端重画。
function dropLeftComposer(sessionId) {
  if (activeSessionId !== sessionId && composerHandover.isHeld(sessionId) && !sessionSplit?.isVisible(sessionId)) disposeCachedTerminal(sessionId);
}
// 切换没成：输入栏照留，状态行写原因并给「重试」；排队的话放回输入框。
function failHeldFallback(sessionId, message) {
  const session = sessions.get(sessionId);
  if (!composerHandover.isHeld(sessionId) || session?.status !== 'dormant') return false;
  session._resumePending = false;
  paintSidebarResumePending(sessionId, false);
  wakeSurface.fail(sessionId, new Error(message));
  scheduleSessionListRender();
  return true;
}
function showTerminal(sessionId, opts = { focus: true }) {
  if (_wakeKeepOptimistic.delete(sessionId)) opts = { ...opts, keepOptimistic: true };
  for (const [sid, entry] of terminalCache) if (sid !== sessionId && !sessionSplit?.isVisible(sid)) entry._codexBackstage?.setVisible(false);
  suspendInactiveTerminalRenderers(sessionId);

  const session = sessions.get(sessionId);
  if (!session) return;
  // 留着的旧输入栏到此交接：记下光标，连同旧终端一起换掉（拆的时候会把框里的字存进草稿）。
  const heldComposer = composerHandover.isHeld(sessionId);
  const heldCaret = composerHandover.take(sessionId, () => {
    rememberComposerPickers(sessionId);
    disposeCachedTerminal(sessionId);
  });
  if (heldComposer && !heldCaret) _wakeRefocus.delete(sessionId); // 等组字时用户点了别处：不把光标抢回来
  const existingInput = terminalPanelEl.querySelector('.floating-input-bar');
  if (opts.reuseCardHistory && !opts.mountTarget && currentView === 'card'
      && existingInput?.dataset.sessionId === sessionId && cardHistoryViews.ready(session)) {
    if (opts.forceScrollBottom) { cardFollowScroll.openLatest(); continueLandingWithOlderCards(sessionId, document.getElementById('msg-overlay')); }
    replyReturnAnchor.apply(sessionId);
    if (opts.focus) existingInput.querySelector('.floating-input-box')?.focus();
    return;
  }

  const cached = getOrCreateTerminal(sessionId);
  // L5：低开销模式下只有当前（及分屏可见）的终端闪光标；关闭且从没开过时不碰任何终端。
  lowOverheadTerminalTuner.apply(terminalCache, lowOverheadStore.get(), sid => sid === sessionId || !!sessionSplit?.isVisible(sid));
  const mountTarget = opts && opts.mountTarget ? opts.mountTarget : terminalPanelEl;
  const embedded = mountTarget !== terminalPanelEl;
  if (embedded) { cached._codexBackstage?.setVisible(false);cached._backstageReadable=false; }
  if (cached._ptyPresentation) { cached._ptyPresentation.dispose(); cached._ptyPresentation = null; }
  if (!embedded) terminalPanelEl.classList.remove('home-active');
  if (!embedded) cardFollowScroll.activate(sessionId, { force: !!opts.forceScrollBottom });
  // Save the outgoing cards before rebuilding the composer. Keeping thousands
  // of old Markdown nodes attached makes every chrome measurement lay out the
  // old conversation again. The history cache retains their DOM/disclosures;
  // the normal history load restores the selected view after chrome is ready.
  if (!embedded && !cardHistoryViews.ready(session)) cardHistoryViews.suspend();

  // Preserve spec 1/2 elements that live inside #terminal-panel (view-toggle, msg-overlay)
  // before innerHTML clear obliterates them; re-attach after.
  if (embedded) mountTarget.replaceChildren();
  else preserveAndClearTerminalPanel();

  // T6：舞台不再自己画头部 —— 面包屑和四个动作都在窗口顶部那条常驻工具栏上。
  // 嵌入模式（扩展投研把同一套 xterm 挂到别的容器里）没有工具栏可填，跳过。
  if (!embedded) paintAppToolbarForSession(sessionId, session, cached);

  // 普通 Session 的用量归 composer；嵌入式投研仍保留自己的指标。
  if (embedded) {
    const metricsOverlay = document.createElement('div');
    metricsOverlay.className = 'terminal-metrics';
    renderMetricsRow(metricsOverlay, session);
    mountTarget.append(metricsOverlay);
  }

  const termContainer = document.createElement('div');
  termContainer.className = 'terminal-container';
  termContainer.addEventListener('click', () => cached.terminal.focus());

  mountTarget.append(termContainer);
  if (!embedded && fileManagerPanel) {
    void fileManagerPanel.syncContext(sessionFilesContext(session));
  }
  if (!embedded) emptyStateEl.style.display = 'none';

  if (!termContainer.contains(cached.container)) {
    termContainer.appendChild(cached.container);
  }
  cached.container.style.display = 'block';

  if (!cached.opened) {
    cached.terminal.open(cached.container);
    cached.opened = true;
    installHiddenRenderGuard(cached.terminal);
    installSharedWidthCache(cached.terminal);
    setupImageHover(cached.terminal, cached.container);
    void hydrateTerminalFromSnapshot(sessionId, cached);
  }
  // Card navigation does not display xterm. Recreating its Canvas/WebGL
  // surface here costs a frame and can stall Windows compositor commits.
  if (embedded || !primaryTerminalDormant()) loadGpuRenderer(cached);
  else unloadGpuRenderer(cached);
  // Behind the opaque cards a visible xterm still paints with its DOM fallback
  // renderer and measures every new glyph: on 2026-10-08 one click on a
  // CJK-heavy Claude session froze the window for 993 ms in xterm _measure.
  // Hide it exactly like inactive terminals; it keeps parsing output into its
  // buffer, and applyViewMode('pty') shows it and runs the visible recovery.
  // It is opened (and measured) above while still displayed.
  if (!embedded) setCardHiddenTerminal(cached, primaryTerminalDormant());
  // 9 月做法下终端常驻卡片后面：卡片视图里暂停它的绘制，进后台时补画（renderer/xterm-card-pause.js）。
  if (!embedded && BACKSTAGE_KEEPS_TERMINAL) setBehindCardsPaused(cached.terminal, currentView === 'card');
  if (embedded) setBehindCardsPaused(cached.terminal, false);
  if (isCodexKind(session.kind) && !isNativeAgent(session)) {
    cached._codexAnswerAccent ||= require('./codex-answer-accent').mountCodexAnswerAccent(cached.terminal, document);
    cached._codexAnswerAccent.refresh();
  }
  setupCodexViewportScrollTracker(sessionId, cached);

  if (!embedded) {
    cached._ptyPresentation = mountTerminalPresentation({
      document, host: termContainer, cached, native: isNativeAgent(session) && session.codeagentRunMode !== 'serve', readOnly: session.readOnly,
      openingBanner: require('../core/native-ui-labels').nativeOpeningBanner(session),
      engine: require('../core/native-ui-labels').nativeUiLabel(session),
      focusComposer: () => mountTarget.querySelector('.floating-input-box')?.focus(),
    });
    if (session.channelPrimary === 'structured' || (session.codeagentRunMode !== 'serve' && ((isNativeSession(session) && ['codex','codex-resume'].includes(session.kind)) || ['claude-stream-json','acp'].includes(session.runtimeBackend)))) {
      cached._codexBackstage ||= createCodexBackstage({ document, ipcRenderer, sessionId,
        getSession:() => sessions.get(sessionId),
        renderProse:text => DOMPurify.sanitize(marked.parse(text, {async:false}), {FORBID_TAGS:['img','video','audio','iframe']}),
        onModeChange:mode => { cached._backstageReadable=mode!=='legacy';const shownInSecondary=!!(sessionSplit?.isVisible?.(sessionId)&&sessionSplit.secondary()?.mode()==='pty');if(cached._backstageReadable || (primaryTerminalDormant() && !shownInSecondary))unloadGpuRenderer(cached);else loadGpuRenderer(cached); },
        focusComposer:() => mountTarget.querySelector('.floating-input-box')?.focus() });
      cached._codexBackstage.mount(termContainer);
      cached._codexBackstage.setVisible(currentView === 'pty', {force:!!opts.forceScrollBottom});
    }
  }

  requestAnimationFrame(() => {
    // Card navigation must not fit/redraw an invisible CLI, or resize a
    // session which a later click has already unmounted. Entering backstage
    // runs scheduleVisibleTerminalRecovery with the final visible geometry.
    if (!termContainer.isConnected || (!embedded && (activeSessionId !== sessionId || primaryTerminalDormant()))) return;
    const dbg = window.__scrollDebug;
    if (dbg && dbg.isOn()) dbg.log('show:raf-enter', { focus: opts.focus, ...dbg.snap(cached.terminal, sessionId) });
    const forcePtyResize = cached._hydrated && cached._needsPtyRedraw;
    fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize });
    if (forcePtyResize) cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    if (dbg && dbg.isOn()) dbg.log('show:after-fit', dbg.snap(cached.terminal, sessionId));
    const nativeKind = isNativeAgent(session) || isCodexKind(session.kind);
    const pinOnShow = !!opts.forceScrollBottom || (!nativeKind && !!opts.focus);
    if (pinOnShow || opts.focus) {
      if (opts.forceScrollBottom) cached._codexFollowBottom = true;
      if (pinOnShow) cached.terminal.scrollToBottom();
      if (dbg && dbg.isOn()) dbg.log('show:after-stb', dbg.snap(cached.terminal, sessionId));
      // A delayed layout frame must not take focus from a card selection or
      // its composer after the user has switched away from the PTY surface.
      if (opts.focus && (embedded || currentView === 'pty')) cached.terminal.focus();
      const vp = cached.container.querySelector('.xterm-viewport');
      if (pinOnShow && vp) vp.scrollTop = vp.scrollHeight;
      if (dbg && dbg.isOn()) dbg.log('show:after-vp1', dbg.snap(cached.terminal, sessionId));

      // Ask xterm's Viewport to sync its inner .xterm-scroll-area height with
      // the buffer length. Without this, a session that grew while display:none
      // can have a stale (short) scrollHeight, causing wheel to max out before
      // the real buffer tail. The instance lives at `_core.viewport` in xterm
      // 5.5 (the previous attempt used `_viewport` which doesn't exist).
      // Do NOT manually set .xterm-scroll-area's height — _charSizeService.height
      // is character height, not line height (line-height multiplier missing),
      // so manual recomputation undershoots and breaks scrollHeight further.
      try {
        const vpInst = cached.terminal && cached.terminal._core && cached.terminal._core.viewport;
        if (vpInst && typeof vpInst.syncScrollArea === 'function') {
          vpInst.syncScrollArea(true);
        }
      } catch {}
      if (dbg && dbg.isOn()) dbg.log('show:after-refresh', dbg.snap(cached.terminal, sessionId));
      requestAnimationFrame(() => {
        if (pinOnShow && vp) vp.scrollTop = vp.scrollHeight;
        // Re-pin xterm's logical viewport too (scrollToBottom may have been
        // a no-op the first time when scrollArea was still stale).
        if (pinOnShow) {
          try { cached.terminal.scrollToBottom(); } catch {}
        }
        if (dbg && dbg.isOn()) dbg.log('show:raf2-final', dbg.snap(cached.terminal, sessionId));
      });
    }
  });
  scheduleVisibleTerminalRecovery(sessionId, cached, {
    pinBottom: !!opts.forceScrollBottom,
  });

  if (cached._ro) cached._ro.disconnect();
  if (cached._resizeHandler) window.removeEventListener('resize', cached._resizeHandler);
  const handleResize = () => {
    // Guard: ResizeObserver/resize can fire while the terminal's parent panel
    // is display:none (e.g. another workspace panel is active). Fitting against a zero-width
    // container collapses xterm to the minimum 1 col and the canvas stays
    // squeezed even after the panel re-opens.
    scheduleFitAndResizeTerminal(sessionId, cached);
  };
  cached._resizeHandler = handleResize;
  window.addEventListener('resize', handleResize);
  cached._ro = new ResizeObserver(handleResize);
  cached._ro.observe(cached.container);

  // Previous minimap (from a prior showTerminal call on any session) gets
  // disposed so xterm onScroll/onRender listeners don't pile up. The new
  // minimap's DOM was already removed when terminalPanelEl.innerHTML cleared.
  if (cached._minimap) { try { cached._minimap.dispose(); } catch {} cached._minimap = null; }
  if (cached._navButtons) { try { cached._navButtons.dispose(); } catch {} cached._navButtons = null; }
  cached._minimap = mountMinimap(sessionId, termContainer, cached.terminal);
  cached._navButtons = mountPromptNavButtons(sessionId, termContainer, cached._minimap);
  if (cached._floatingInput) { try { cached._floatingInput.dispose(); } catch {} cached._floatingInput = null; }
  cached._floatingInput = session.readOnly
    ? null
    : isAccountLocked(sessionId, session)
      ? mountAccountLockedBar(sessionId, termContainer)
      : mountFloatingInput(sessionId, termContainer, cached.terminal);
  updateFloatingBarState();
  if (_wakeRefocus.delete(sessionId)) {
    const box = cached._floatingInput?.inputBox || [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === sessionId)?.querySelector('.floating-input-box');
    if (box && activeSessionId === sessionId) { box.focus(); placeCaretAtContenteditableEnd(box); }
  }
  if (heldCaret && activeSessionId === sessionId) composerHandover.restore(heldCaret, cached._floatingInput?.inputBox || terminalPanelEl.querySelector('.floating-input-box'), placeCaretAtContenteditableEnd);

  // === Spec 2 · S7: 切换 session 时加载真实历史卡片 ===
  if (!embedded && currentView === 'card') {
    // loadSessionHistoryToOverlay handles its own clear + Map.clear + placeholder
    // for empty/error/non-Claude cases. Don't pre-clear here.
    if (!cardHistoryViews.ready(session)) _cardHistoryHydratedSid = null;
    if (typeof loadSessionHistoryToOverlay === 'function'
        && (!opts.reuseCardHistory || !cardHistoryViews.ready(session))) {
      // 卡片视图切换 session 时也跳到最新对话，与上方 PTY 的 pinOnShow focus 兜底对称：
      // 切到不同 session 时靠 opts.focus；重复点击当前侧栏项时靠显式 forceScrollBottom。
      // view 切换（PTY↔卡片）走 applyViewMode 不经此处、不传 forceScrollBottom，保持阅读位置不受影响。
      // 唤醒即可打字：唤醒完成换成活会话时，保留唤醒期间排队的气泡。
      loadSessionHistoryToOverlay(sessionId, { forceScrollBottom: !!opts.forceScrollBottom, ...(opts.keepOptimistic ? { keepOptimistic: true } : {}) }).catch(err => {
        console.warn('[showTerminal] loadSessionHistoryToOverlay failed:', err);
      });
    }
  } else if (!embedded) {
    // PTY view: just clear msg-overlay (don't load cards user can't see)
    const overlay = document.getElementById('msg-overlay');
    if (overlay) {
      cardHistoryViews.suspend();
      overlay.innerHTML = '';
      if (window._sessionTurns) window._sessionTurns.clear();
    }
    _cardHistoryHydratedSid = null;
  }
  // Spec 3 · W15：切 session 时清旧 indicator + 按新 active session 状态重建
  if (typeof _updateStreamingIndicator === 'function') {
    _updateStreamingIndicator(sessionId);
  }
}

// 扩展投研复用同一套 xterm/PTY，不创建镜像终端。研究 Session 只改变挂载位置，
// 生命周期、输入、工具调用与 transcript 仍由 Hub 原生 SessionManager 管理。
const _xresearchRequestedSessionViews = new Map();
window.__xresearchSessionBridge = {
  async open(sessionId, view = 'card', preparedSession = null) {
    const requestedView = view === 'pty' ? 'pty' : 'card';
    _xresearchRequestedSessionViews.set(sessionId, requestedView);
    setTimeout(() => {
      if (_xresearchRequestedSessionViews.get(sessionId) === requestedView) {
        _xresearchRequestedSessionViews.delete(sessionId);
      }
    }, 5000);
    let session = sessions.get(sessionId);
    // Agent League ensures the live process in main before opening a surface.
    // The IPC reply and session-created push are independent messages, so the
    // local Map can briefly retain the old dormant shell. Adopt the authoritative
    // reply immediately and never race into a second generic dormant resume/picker.
    if (preparedSession && preparedSession.id === sessionId && preparedSession.status !== 'dormant') {
      const previous = session || {};
      sessions.set(sessionId, {
        ...previous,
        ...preparedSession,
        pinned: previous.pinned || preparedSession.pinned || false,
        bottomed: !(previous.pinned || preparedSession.pinned)
          && !!(previous.bottomed || preparedSession.bottomed),
        unreadCount: previous.unreadCount || 0,
        suspendedAt: null,
        suspendReason: null,
      });
      session = sessions.get(sessionId);
      scheduleSessionListRender();
    }
    if (!session) {
      _xresearchRequestedSessionViews.delete(sessionId);
      return { ok: false, error: 'session-missing' };
    }
    if (session.status === 'dormant') {
      await resumeDormantSession(sessionId, { forceScrollBottom: true });
      session = sessions.get(sessionId) || session;
    }
    await selectSession(sessionId, { forceScrollBottom: true });
    applyViewMode(requestedView);
    return { ok: true, session: sessions.get(sessionId) || session, view: requestedView };
  },
  async mount(sessionId, hostEl) {
    if (!hostEl) return { ok: false, error: 'host-missing' };
    const session = sessions.get(sessionId);
    if (!session) return { ok: false, error: 'session-missing' };
    activeMeetingId = null;
    activeSessionId = sessionId;
    clearSessionAttention(session, { clearUnread: true });
    ipcRenderer.send('focus-session', { sessionId });
    hostEl.classList.add('terminal-panel', 'cx-native-terminal-mounted');
    showTerminal(sessionId, { focus: false, forceScrollBottom: true, mountTarget: hostEl });
    renderSessionList();
    return { ok: true, session };
  },
  clear(hostEl) {
    if (!hostEl) return;
    hostEl.replaceChildren();
    const empty = document.createElement('div');
    empty.className = 'cx-terminal-empty';
    empty.textContent = '选择已有 Session，或发起任务后在这里查看原生 CLI。';
    hostEl.appendChild(empty);
  },
  list() {
    return Array.from(sessions.values()).filter((row) => row && ['xresearch-research', 'agent-league', 'agent-league-virtual'].includes(row.purpose));
  },
  get(sessionId) {
    return sessions.get(sessionId) || null;
  },
};

const { createTerminalMinimapFactory } = require('./terminal-minimap.js');
const terminalMinimapFactory = createTerminalMinimapFactory({
  document,
  getTerminalCache: (sessionId) => terminalCache.get(sessionId),
  ownsTranscript: (sessionId, terminal) => isCodexOwnedTranscript(sessions.get(sessionId), terminal),
  navigateTranscript: (sessionId, terminal, direction) => navigateCodexTranscript(sessions.get(sessionId), terminal, direction),
  promptLineRe: PROMPT_LINE_RE,
  aiMarkersRe: AI_MARKERS_RE,
  flashPromptLine: (terminal, lineNumber) => flashPromptLine(terminal, lineNumber),
  requestAnimationFrame: (fn) => requestAnimationFrame(fn),
});
const { mountMinimap, mountPromptNavButtons } = terminalMinimapFactory;
const { createTurnCardRenderer } = require('./turn-card-renderer.js');
function syncTurnPresentationToSession(sessionId, presentation, turn) {
  turnSpeedDisplay.observe(sessionId, turn);
  if (turn?.role === 'assistant') composerWaits.progress(sessionId, Number(turn.ts) || Date.parse(turn.ts));
  const session = sessions.get(sessionId);
  if (!session || !presentation || !turn || turn.role !== 'assistant') return;
  if (isNativeSession(session)) {
    if (!sessionRuntimeIsActive(session)) { session.currentCardActivity=null; return; }
    if (!turn.id?.includes(':'+session.nativeRuntime?.turnId+':')) return;
  }
  if (session.runtimeBackend === 'claude-stream-json') {
    if (!sessionRuntimeIsActive(session)) { session.currentCardActivity=null; return; }
    const runtime = session.nativeRuntime || {};
    if (turn.userMessageId !== runtime.userMessageId
        && !(runtime.backgroundActivities || []).some(activity => activity.id === turn.userMessageId)) return;
  }
  const current = presentation.currentActivity;
  const activities = Array.isArray(presentation.activities) ? presentation.activities : [];
  const lastActivity = activities.length ? activities[activities.length - 1] : null;
  let adoptedLiveActivities = false;
  if (!session.livePresentationCardId && Array.isArray(session.liveToolActivities) && session.liveToolActivities.length
      && sessionRuntimeIsActive(session)
      && !(presentation.delivery && presentation.delivery.complete)) {
    session.livePresentationCardId = turn.id || null;
    adoptedLiveActivities = !!session.livePresentationCardId;
  }
  if (current) {
    session.currentCardActivity = {
      turnId: turn.id || null,
      activityId: current.id || null,
      status: current.status,
      label: [current.title, current.detail].filter(Boolean).join('：'),
      observedAt: Date.now(),
    };
  } else if (presentation.delivery && presentation.delivery.complete) {
    const runtimeActive = sessionRuntimeIsActive(session);
    const ownsLivePresentation = !!turn.id && session.livePresentationCardId === turn.id;
    // A full-history refresh also visits old completed turns. Do not let one of
    // those cards erase the in-flight activity that belongs to the new turn.
    if (!runtimeActive || ownsLivePresentation) {
      liveHookRerenders().cancel(turn.id); // 完成路径已整卡画过，排队的 hook 重画不必再画一次大卡
      if (!session.currentCardActivity || !session.currentCardActivity.turnId
          || session.currentCardActivity.turnId === turn.id) session.currentCardActivity = null;
      session.liveToolActivities = [];
      session.livePresentationCardId = null;
    }
  } else if (sessionRuntimeIsActive(session) && lastActivity) {
    session.currentCardActivity = {
      turnId: turn.id || null,
      activityId: lastActivity.id || null,
      status: lastActivity.status,
      label: `刚完成：${[lastActivity.title, lastActivity.detail].filter(Boolean).join('：')}`,
      observedAt: Date.now(),
    };
  }
  if (sessionId !== activeSessionId) return;
  const target = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  if (target) paintTerminalRuntimeStatus(target, session);
  if (adoptedLiveActivities) queueMicrotask(() => liveHookRerenders().schedule(turn.id, { group: sessionId }));
}
const { createCardFollowScroll } = require('./card-follow-scroll');
// 卡片刚挂好时目录还没刷新（它等下一帧），所以这里当场现找，不读目录的缓存。设置里关掉后照旧滚到底。
function latestRealQuestionCard() {
  const overlay = document.getElementById('msg-overlay');
  if (!overlay || currentView !== 'card' || !activeSessionId) return null;
  const bridgeMessageKind = () => null;
  const { isTeamMessage } = require('./team-notice-identity');
  const cards = overlay.querySelectorAll(':scope > .turn-card.user');
  for (let i = cards.length - 1; i >= 0; i--) {
    const card = cards[i];
    if (card.dataset.sessionId && card.dataset.sessionId !== String(activeSessionId)) continue;
    const turn = card.dataset.turnId && window._sessionTurns ? window._sessionTurns.get(card.dataset.turnId) : null;
    const text = turn && typeof turn.text === 'string' ? (turn.assistantContext?.userText ?? turn.text)
      : (card.querySelector('.turn-body')?.textContent || '');
    if (!bridgeMessageKind(text) && !isTeamMessage(text)) return card;
  }
  return null;
}
const cardFollowScroll = createCardFollowScroll({ element: document.getElementById('msg-overlay'), window, document,
  landingTarget: () => { try { return latestRealQuestionCard(); } catch { return null; } },
  landOnOpen: () => document.documentElement.dataset.cardOpenAt !== 'bottom' });
// 最新提问不在首屏已加载的卡片里（回答的进展卡很多）时，再往前加载至多 2 页去找；找不到就照旧停在最新处。
const _landingOlderTries = new Map();
function continueLandingWithOlderCards(sessionId, container) {
  if (sessionId !== activeSessionId || !cardFollowScroll.landingMissing()) { _landingOlderTries.delete(sessionId); return; }
  const tries = _landingOlderTries.get(sessionId) || 0;
  if (!cardHistoryPager.get(sessionId).more || tries >= 2) { _landingOlderTries.delete(sessionId); cardFollowScroll.giveUpLanding(); return; }
  _landingOlderTries.set(sessionId, tries + 1);
  // 本函数常在上一页加载的收尾里被调到，那时翻页器还标着「加载中」：延后执行，
  // 等它复位再翻下一页；到时再确认一次还在等。定位最多等 8 秒，过时自然放弃。
  const go = left => setTimeout(() => {
    if (sessionId !== activeSessionId || !cardFollowScroll.landingMissing()) return;
    if (cardHistoryPager.get(sessionId).busy) { if (left > 0) go(left - 1); return; }
    void cardHistoryPager.more(sessionId, container);
  }, 30);
  go(100);
}
// 长回复回来看：没在看时跑完的长回复，切回来停在回复开头（见 reply-return-anchor.js）。
const { createReplyReturnAnchor, isSessionInView } = require('./reply-return-anchor');
const replyReturnAnchor = createReplyReturnAnchor({
  element: document.getElementById('msg-overlay'), follow: cardFollowScroll,
  isViewing: id => isSessionInView(id, {
    activeSessionId, currentView, hasFocus: document.hasFocus(), hidden: document.hidden,
    homeActive: terminalPanelEl.classList.contains('home-active'),
    conversationVisible: terminalPanelEl.style.display !== 'none', appToolbarView: currentAppToolbarView(),
  }),
});
const applyReplyReturnAnchor = () => { if (activeSessionId) replyReturnAnchor.apply(activeSessionId); };
window.addEventListener('focus', applyReplyReturnAnchor);
document.addEventListener('visibilitychange', () => { if (!document.hidden) applyReplyReturnAnchor(); });
require('./turn-error-help').install({ document, window, ipcRenderer });
// 统一错误卡与一键求助（5.5.24）：window.HubErrorCard / window.HubAssist，见 hub-error-card.js。
require('./hub-error-card').install({ document, window, ipcRenderer, sessionKind: id => sessions.get(id)?.kind });
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => require('./composer-enter-key').bindSetting({ document, storage: localStorage }), { once: true });
else require('./composer-enter-key').bindSetting({ document, storage: localStorage });
const turnCardRenderer = createTurnCardRenderer({
  document,
  window,
  // 结构化会话卡内批准框挂出 / 撤下：让同一会话输入框旁的 Claude 原生面板重新核对（同一条请求只留一处）。
  onCardPermChanged: sessionId => { for (const bar of document.querySelectorAll('.floating-input-bar')) if (bar.dataset.sessionId === String(sessionId)) bar._claudeNativeControls?.recheck(); },
  navigator,
  copyText: (text, options) => clipboardController.copyText(text, options),
  CSS,
  marked,
  DOMPurify,
  formatAbsoluteTime,
  normalizeMarkdownPathBreaks,
  escapeHtml,
  wrapPathLinksInElement: (rootEl, opts) => wrapPathLinksInElement(rootEl, opts),
  getActiveSessionId: () => activeSessionId,
  getSessionContext: (sessionId) => sessions.get(sessionId) || null,
  openAttachment: (target, opts) => openPathInHub(target, opts),
  readToolResult: reference => ipcRenderer.invoke(reference.source==='claude-stream-json'?'claude-native:tool-result':reference.source==='claude-transcript-file'?'claude-transcript:tool-result':reference.source==='codex-app-server'?'codex-native:tool-result':'acp:tool-result', reference),
  onTurnPresentation: syncTurnPresentationToSession,
  updateStreamingIndicator: (sessionId) => _updateStreamingIndicator(sessionId),
  renderMathInElement: window.renderMathInElement,
  notify: (message, level) => showPreviewNotice(message, level),
  enableWebHandoff: true,
});
// 卡片报错提示的「重启会话并重发」先给看要重发的正文（renderer/turn-error-help.js），和「重新生成…」同一个确认框。
window.__hubConfirmCardResend = options => turnCardRenderer.confirmCardResend(options);
require('./card-prefix-fork').configureStatus((channel, payload) => ipcRenderer.invoke(channel, payload),
  () => turnCardRenderer.refreshCardActions());
const {
  renderTurnCard,
  rerenderTurn,
  mountTurnCard,
  mountOptimisticUserCard,
  turnRenderSignature,
  mountSessionTurnCard,
  isCardOverlayAtBottom: _isCardOverlayAtBottom,
} = turnCardRenderer;
const { formatRecentConversation } = require('./recent-turn-copy.js');
const { createCardMultiSelectController } = require('./card-multi-select.js');
// 微信式多选：卡片头部「多选」按钮进入，逐条勾选后一次性复制。
// 剪贴板走同一个写入方（clipboardController），不碰 navigator.clipboard。
const cardMultiSelectController = createCardMultiSelectController({
  document,
  window,
  navigator,
  copyText: (text, options) => clipboardController.copyText(text, options),
  getActiveSessionId: () => activeSessionId,
  getTurnById: (turnId) => window._sessionTurns && window._sessionTurns.get(turnId),
  extractVisibleCardText: copyableCardText,
  onWebHandoff: entries => executeWebChatHandoff({ entries }),
});
// init 失败（index.html 漂移、操作条节点没了）必须出声：否则圆圈画得出来、
// 点了没反应，用户只会觉得"卡了"。
if (!cardMultiSelectController.init()) {
  console.warn('[card-multi-select] 操作条节点缺失，多选功能未接线');
}
const chatgptBridgeController = createChatgptBridgeController({
  document,
  window,
  ipcRenderer,
  getActiveSessionId: getFocusedSessionId,
  getLatestAssistantText: async () => {
    const sessionId = getFocusedSessionId();
    const overlay = sessionSplit?.isSecondaryFocused() ? sessionSplit.secondary().overlay : document.getElementById('msg-overlay');
    const cards = [...overlay.querySelectorAll(':scope > .turn-card:not(.user)')];
    const card = cards[cards.length - 1];
    const visibleText = card ? extractVisibleCardText(card.querySelector('.turn-body')) : '';
    if (visibleText.trim()) return visibleText;
    if (!sessionId) return '';
    const transcriptText = await ipcRenderer.invoke('get-last-assistant-text', sessionId);
    return typeof transcriptText === 'string' ? transcriptText : '';
  },
});
chatgptBridgeController.init();

async function copyRecentTurnsForSession(sessionId, count = 3) {
  const session = sessions.get(sessionId);
  if (!session) return { text: '', copiedRounds: 0, availableRounds: 0, requestedRounds: count };
  const result = await ipcRenderer.invoke('parse-session-transcript', {
    hubSessionId: sessionId,
    ccSessionId: session.ccSessionId || null,
    transcriptPath: session.transcriptPath || null,
    kind: session.kind || null,
    opts: { limit: 30, fromTail: true },
  });
  const entries = result && Array.isArray(result.turns)
    ? result.turns.map(turn => ({
      role: turn.role,
      text: turn.text,
      kind: turn.kind || session.kind,
      model: turn.model,
    }))
    : [];
  const formatted = formatRecentConversation(entries, count);
  if (!formatted.text) return formatted;
  const copied = await clipboardController.copyText(formatted.text,{source:'recent-conversation',silent:true});
  if (!copied.ok) throw new Error(copied.reason || '复制失败');
  return formatted;
}

function recordSessionArtifacts(session, text, timestamp = Date.now()) {
  if (!session || !text) return false;
  const existing = Array.isArray(session.recentArtifacts) ? session.recentArtifacts.slice(-8) : [];
  const additions = [];
  const normalized = normalizeMarkdownPathBreaks(String(text).slice(-120_000));
  const pathCandidates = collectPathCandidates(normalized, session.cwd || null, { includeDirectories: false }).slice(-24);
  for (const candidate of pathCandidates) {
    if (!candidate || candidate.isUrl || !candidate.openPath) continue;
    try {
      if (!fs.statSync(candidate.openPath).isFile()) continue;
    } catch {
      continue;
    }
    additions.push({ path: candidate.openPath, timestamp: Number(timestamp) || Date.now() });
  }
  if (!additions.length) return false;
  const byPath = new Map();
  for (const artifact of existing.concat(additions)) {
    if (!artifact || !artifact.path) continue;
    let key;
    try { key = path.resolve(artifact.path).toLowerCase(); }
    catch { key = String(artifact.path).toLowerCase(); }
    byPath.set(key, artifact);
  }
  session.recentArtifacts = Array.from(byPath.values())
    .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
    .slice(-8);
  fileManagerPanel?.updateConversation(session.id, session.recentArtifacts);
  return true;
}
function scheduleCodexHistoryRetry(sessionId, attempt = 0, opts = {}) {
  if (!sessionId || attempt >= 6) return;
  if (!window._codexHistoryRetryState) window._codexHistoryRetryState = new Map();
  const prev = window._codexHistoryRetryState.get(sessionId);
  if (prev && prev.timer) {
    try { clearTimeout(prev.timer); } catch {}
  }
  const delay = Math.min(1000 + attempt * 500, 3000);
  const timer = setTimeout(() => {
    window._codexHistoryRetryState.delete(sessionId);
    if (sessionId !== activeSessionId || currentView !== 'card') return;
    loadSessionHistoryToOverlay(sessionId, {
      codexRetryAttempt: attempt + 1,
      incremental: opts.incremental === true,
    }).catch(err => {
      console.warn('[codex-history-retry] reload failed:', err);
    });
  }, delay);
  window._codexHistoryRetryState.set(sessionId, { timer, attempt });
}

// === Spec 2 v1.0.0 · S5 loadSessionHistoryToOverlay ===
// Load historical turns for a session and mount them as cards into #msg-overlay.
//
// Used by:
//   - showTerminal (S7) when switching to a Claude/Codex/Kimi session in card view
//   - User explicit "reload history" action (future)
//
// Workflow:
//   1. Resolve container = #msg-overlay; missing → warn + bail
//   2. Clear container + clear _sessionTurns Map (multi-session safety)
//   3. Look up session via existing `sessions` Map (showTerminal pattern, line ~1080)
//   4. unsupported kind (outside Claude/Codex/Kimi families) → friendly placeholder, skip IPC
//   5. invoke('parse-session-transcript', { hubSessionId, ccSessionId, opts })
//   6. Handle result:
//      - turns.length === 0 → placeholder ("会话尚未产生历史" or error text)
//      - turns.length > 0   → loop mountSessionTurnCard, then ONE bottom-scroll
//        (don't autoScroll per mount — would jitter and force N reflows)
//   7. Return { mounted, error }
//
// Boundary notes:
//   * Does NOT touch showTerminal — S7 will integrate
//   * Does NOT register IPC listeners for turn-complete-event — that's S6
//   * Falls back to ipcRenderer.invoke even if `sessions.get` returns null;
//     main.js handler does its own session lookup and returns
//     'transcript not found' for unknown ids — we display that as the error.
// 2026-09-26：全量加载先把卡片挂进离屏 staging（分批让出主线程），最后才整体插入；
// 增量刷新只在页面容器里查重，看不到 staging。PTY 会话一打开，CLI 恢复时的终端输出
// 就会触发增量刷新，把最新一整轮再挂一遍 → 同一批卡两份、结果夹在进展中间。
// 同一会话的增量 / 更早页一律排在进行中的全量之后，与全量互斥。
// 每一代只记一份「整页重载」请求：state = waiting（视图在真实终端，等回到卡片）/ running / done。
//   - 同一代的第二条通知：不再作废、不再加载（不论第一笔进行中还是已完成）；第一笔失败退回 waiting，下一次触发再试；
//   - 回到卡片（applyViewMode）时这一代还没加载完：共用同一笔请求，不另起一笔。
const _channelSwapReloads = new Map();
function startChannelSwapReload(sessionId, entry) {
  entry.state = 'running';
  entry.run = Promise.resolve().then(() => loadSessionHistoryToOverlay(sessionId)).then(result => {
    if (_channelSwapReloads.get(sessionId) !== entry) return result;
    // 加载被别的整页加载顶替（stale）或出错：退回等待，下一次触发再试。
    if (result && result.error) { entry.state = 'waiting'; entry.run = null; } else entry.state = 'done';
    return result;
  }, error => {
    console.warn('[channel-swap] history reload failed:', error);
    if (_channelSwapReloads.get(sessionId) === entry) { entry.state = 'waiting'; entry.run = null; }
    return null;
  });
  return entry.run;
}
function scheduleChannelSwapReload(sessionId) {
  const gen = require('./channel-session-merge').channelGeneration(sessions.get(sessionId));
  let entry = _channelSwapReloads.get(sessionId);
  if (!entry || entry.gen !== gen) {
    if (_cardHistoryHydratedSid === sessionId) _cardHistoryHydratedSid = null;
    cardHistoryViews.invalidate(sessionId);
    if (typeof questionHistoryIndex !== 'undefined') questionHistoryIndex.reset(sessionId);
    entry = { gen, state: 'waiting', run: null };
    _channelSwapReloads.set(sessionId, entry);
  }
  if (entry.state !== 'waiting') return entry.run || Promise.resolve(null);
  // 视图此刻在真实终端：先不加载，回到卡片时 applyViewMode 经 sharedChannelSwapReload 共用这一笔。
  if (sessionId !== activeSessionId || currentView !== 'card') return Promise.resolve(null);
  return startChannelSwapReload(sessionId, entry);
}
// 回到卡片时：这一代的整页重载还没完成就共用它（没开始就现在开始）；已完成或不是结构化换代返回 null，照常加载。
function sharedChannelSwapReload(sessionId) {
  const entry = _channelSwapReloads.get(sessionId);
  if (!entry || entry.state === 'done') return null;
  return entry.state === 'running' ? entry.run : startChannelSwapReload(sessionId, entry);
}

async function loadSessionHistoryToOverlay(sessionId, opts = {}) {
  if (!window._cardFullLoadBySid) window._cardFullLoadBySid = new Map();
  const fullLoads = window._cardFullLoadBySid;
  if (opts.incremental === true || opts.older) {
    // 等「当前最新」的整页加载完成：等待期间又起了一次整页加载（例如换句柄的重载）就接着等它，不在两次之间插进来。
    for (let pending = fullLoads.get(sessionId); pending; pending = fullLoads.get(sessionId)) {
      await pending.catch(() => {});
      if (fullLoads.get(sessionId) === pending) break;
    }
    return loadSessionHistoryToOverlayUnserialized(sessionId, opts);
  }
  const run = loadSessionHistoryToOverlayUnserialized(sessionId, opts);
  fullLoads.set(sessionId, run);
  try { return await run; }
  finally {
    if (fullLoads.get(sessionId) === run) {
      fullLoads.delete(sessionId);
      // A full history mount may have replaced the optimistic queue bubbles.
      if (sessionId===activeSessionId && currentView==='card' &&
          sessions.get(sessionId)?.nativeRuntime?.queued?.some(entry=>entry.dshQueue) &&
          typeof updateFloatingBarState==='function') updateFloatingBarState();
    }
  }
}

async function loadSessionHistoryToOverlayUnserialized(sessionId, opts = {}) {
  // Spec 3 · B1 增量 mount：opts.incremental=true 时不清 container/Map，
  // 依赖 mountSessionTurnCard 内的 turnId dedup 自动跳过已 mount 的 turn。
  // 用于 throttle reload（同 sessionId 反复）— 把"全清重建"压成"只 append 新增"。
  // 切 session 时调用方传默认（incremental=false）走全量。
  const forceScrollBottom = opts.forceScrollBottom === true;

  // 1. resolve container
  const container = document.getElementById('msg-overlay');
  if (!container) {
    console.warn('[loadSessionHistoryToOverlay] container not found (msg-overlay missing)');
    return { mounted: 0, error: 'container missing' };
  }
  if (sessionId !== activeSessionId || currentView !== 'card') return {mounted: 0, error: 'stale load'};
  const viewSession = sessions.get(sessionId) || {id: sessionId};
  // keepOptimistic（唤醒即可打字）：唤醒期间排队、还没发出的临时气泡原样放回，按「加载期间新挂的卡」保留在最新位置。
  // 先于 activate 采集：activate 可能把容器清空或换成缓存。
  const optimisticCards = () => Array.from(container.querySelectorAll(':scope > .turn-card[data-optimistic="true"]'))
    .filter(card => card.dataset.sessionId === String(sessionId));
  const ownOptimistic = optimisticCards();
  const keptOptimistic = opts.keepOptimistic === true ? ownOptimistic : [];
  turnCardRenderer.noteActiveSession();
  const view = cardHistoryViews.activate(viewSession);
  // 增量刷新撞上会话身份变化（更新或重开后，后台给出新的会话编号，或记录文件路径晚到）：activate 已清空容器，增量只补回最新一轮，
  // 旧回复要切走再切回才出现，刚发的气泡也没了。改走一次整页读取，气泡放回。
  // 整页读取没成（读取出错、新记录文件还没生成）就记着，下一笔刷新接着读整页，读成为止。
  if (!window._cardIdentityReloads) window._cardIdentityReloads = new Set();
  if (view.hydrated) window._cardIdentityReloads.delete(sessionId);
  const reloadWholePage = bubbles => {
    window._cardIdentityReloads.add(sessionId);
    for (const card of bubbles) {
      // 没带提交号的斜杠命令（终端会话的 /clear 会换编号）：正式的命令卡认领不了它，留着就成两张，照旧由命令卡接替。
      if (!card.dataset.clientSubmissionId && /^\s*\//.test(card.dataset.optimisticText || '')) card.remove();
      else if (card.parentNode !== container) container.appendChild(card);
    }
    return loadSessionHistoryToOverlay(sessionId, { keepOptimistic: true, forceScrollBottom });
  };
  if (opts.incremental === true && !opts.older && !view.hydrated && (view.changed || window._cardIdentityReloads.has(sessionId))) {
    return reloadWholePage(ownOptimistic);
  }
  if (view.hydrated) turnCardRenderer.refoldReturned(sessionId);
  const incremental = opts.incremental === true || view.hydrated;
  if (view.changed && !view.hydrated && !opts.older) {
    cardHistoryPager.reset(sessionId);
    if (typeof questionHistoryIndex !== 'undefined') questionHistoryIndex.reset(sessionId);
  }
  const pageState = cardHistoryPager.get(sessionId);
  const paged = !opts.parseOpts || opts.older;
  const pageLimit = opts.older ? Math.max(pageState.limit + cardHistoryPager.PAGE_CARDS, Number(opts.limitTo) || 0) : cardHistoryPager.INITIAL_CARDS;
  if (view.hydrated) _cardHistoryHydratedSid = sessionId;
  const overlayScrollBeforeLoad = {
    top: container.scrollTop,
    wasAtBottom: forceScrollBottom || _isCardOverlayAtBottom(container),
  };
  // 卡片马上要重新加载：只做标记，等新卡挂好（restore）再定位，不在旧卡上提前定位。
  if (forceScrollBottom) cardFollowScroll.openLatest({ defer: true });
  const followSnapshot = cardFollowScroll.capture();

  // 2. clear container + Map (avoid stale turns from previous session)
  if (!incremental) {
    container.innerHTML = '';
    for (const card of keptOptimistic) container.appendChild(card);
    if (!window._sessionTurns) window._sessionTurns = new Map();
    window._sessionTurns.clear();
    turnCardRenderer.clearTurnRenderSignatures();
  } else if (!window._sessionTurns) {
    window._sessionTurns = new Map();
  }
  // 增量（activate 换上了缓存）：不清容器，被换下的待发气泡放回末尾。
  if (incremental) for (const card of keptOptimistic) if (card.parentNode !== container) container.appendChild(card);

  // helper: render a placeholder line inside the cleared container.
  // Incremental refreshes must never call this: a transient empty/error result
  // is not evidence that already-rendered authoritative turns disappeared.
  const showPlaceholder = (html) => {
    // 唤醒期间排队的气泡：按此刻页面上本会话的待发气泡放回（等待期间新挂的不丢、已撤回的不复现）。
    const live = opts.keepOptimistic === true
      ? Array.from(container.querySelectorAll(':scope > .turn-card[data-optimistic="true"]')).filter(card => card.dataset.sessionId === String(sessionId)) : [];
    container.innerHTML =
      '<div class="msg-overlay-placeholder">' + html + '</div>';
    for (const card of live) container.appendChild(card);
  };
  // 加载历史失败且是已知问题（如 DSH 运行环境不完整）时，用统一报错卡片显示，带「一键修复」等按钮，
  // 不再只给一行提示文字让用户去找不存在的按钮（2026-11-17 同事反馈）。
  const showHistoryError = (msg) => {
    let card = '';
    try {
      if (require('../core/known-issues').matchKnownIssue({ area: 'session', details: msg })) {
        card = require('./hub-error-card').html({ area: 'session', title: '', details: msg });
      }
    } catch (_) { card = ''; }
    if (!card) return false;
    container.innerHTML = '<div class="msg-overlay-placeholder msg-overlay-error">' + card
      + '<div class="msg-overlay-error-alt"><a href="#" data-action="switch-to-pty">切到 PTY 视图查看终端</a></div></div>';
    return true;
  };

  // 3. look up session info — same pattern as showTerminal (line ~1080)
  let session = null;
  try {
    if (typeof sessions !== 'undefined' && sessions && typeof sessions.get === 'function') {
      session = sessions.get(sessionId) || null;
    }
  } catch (err) {
    console.warn('[loadSessionHistoryToOverlay] sessions.get threw:', err);
  }
  const ccSessionId = session ? (session.ccSessionId || null) : null;
  const transcriptPath = session ? (session.transcriptPath || null) : null;
  const kind = session ? (session.kind || null) : null;

  // 4. kind gate — all transcript-backed coding CLIs share the card experience.
  const supportsCardHistory = kind && (isNativeSession(session) || isClaudeFamily(kind) || isTranscriptCliKind(kind));
  if (kind && !supportsCardHistory) {
    showPlaceholder(
      '该会话没有结构化历史 — '
      + '<a href="#" data-action="switch-to-pty">切到 PTY 视图</a>'
    );
    return { mounted: 0, error: null };
  }

  // Full hydration and streaming incremental refreshes are independent lanes.
  // A terminal-data refresh can start while the initial full-history parse is
  // still running. If both lanes share one generation, the cheap limit:1
  // refresh invalidates the authoritative full result and leaves the overlay
  // stuck at "loading" with only the newest assistant card. Keep newest-wins
  // semantics within each lane while preserving the session/view ownership
  // guards shared by both.
  const loadLane = opts.older ? 'older' : incremental ? 'incremental' : 'full';
  const loadSeq = Date.now() + ':' + Math.random().toString(36).slice(2);
  if (!window._cardLoadSeqBySid) window._cardLoadSeqBySid = new Map();
  const previousLoadSeqs = window._cardLoadSeqBySid.get(sessionId);
  const loadSeqs = previousLoadSeqs && typeof previousLoadSeqs === 'object'
    ? { ...previousLoadSeqs }
    : {};
  // 在本次之后开始的全量加载会清空容器、重建权威快照；在它之前发出的增量 /
  // 更早页结果已经过期，再挂就会落在它的 staging 之外，成为重复卡。
  const fullSeqAtStart = loadSeqs.full;
  loadSeqs[loadLane] = loadSeq;
  window._cardLoadSeqBySid.set(sessionId, loadSeqs);
  const isStaleLoad = () => (
    sessionId !== activeSessionId
    || currentView !== 'card'
    || !window._cardLoadSeqBySid.get(sessionId)
    || window._cardLoadSeqBySid.get(sessionId)[loadLane] !== loadSeq
    || (loadLane !== 'full' && window._cardLoadSeqBySid.get(sessionId).full !== fullSeqAtStart)
  );
  if (!incremental) {
    container.innerHTML = require('./card-history-views').loadingMarkup();
    // 读取占位会整体覆盖容器：保留的待发气泡再放回一次，后面按「加载期间新挂的卡」并入。
    for (const card of keptOptimistic) container.appendChild(card);
  }

  const showRefreshError = message => {
    let status = container.querySelector(':scope > .card-history-status');
    if (!status) {
      status = document.createElement('div'); status.className = 'card-history-status';
      status.setAttribute('role', 'status'); container.appendChild(status);
    }
    const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重试';
    retry.addEventListener('click', () => {
      if (sessionId !== activeSessionId || currentView !== 'card') return;
      retry.disabled = true;
      loadSessionHistoryToOverlay(sessionId).catch(error => console.warn('[card-history retry]', error));
    });
    status.replaceChildren(document.createTextNode('历史同步暂未完成：' + message + ' '), retry);
  };

  // 手机发过话的会话：先取回 Hub 记下的手机原文，用户卡片才能标「手机」（每个会话只取一次，之后靠推送）。
  if (!window._phonePromptsLoaded) window._phonePromptsLoaded = new Set();
  if (!window._phonePromptsLoaded.has(sessionId)) {
    window._phonePromptsLoaded.add(sessionId);
    try {
      require('../core/phone-prompt-origin').remember(sessionId,
        await ipcRenderer.invoke('assistant:phone-session-prompts', sessionId));
    } catch (err) { console.warn('[phone-prompt-origin] load failed:', err && err.message); }
    if (isStaleLoad()) return { mounted: 0, error: 'stale load' };
  }

  // 5. invoke IPC (let main.js apply default opts: limit:50, fromTail:true)
  const refreshTurnIds=view.changed && view.hydrated && session?.runtimeBackend==='codex-app-server'
    ? [...new Set([...window._sessionTurns.values()].map(turn=>turn.providerTurnId
      || (turn.displayTurnKey?.startsWith(session.codexSid+':')?turn.displayTurnKey.slice((session.codexSid+':').length):null)).filter(Boolean))] : [];
  let result;
  try {
    result = await ipcRenderer.invoke('parse-session-transcript', {
      hubSessionId: sessionId,
      ccSessionId,
      transcriptPath,
      kind,
      opts: paged ? { limit: pageLimit + 1, fromTail: true, includeBranchHistory: true,refreshTurnIds,
        refreshDisplayIds:refreshTurnIds.length?[...window._sessionTurns.keys()]:[] } : opts.parseOpts,
    });
  } catch (err) {
    if (isStaleLoad()) return { mounted: 0, error: 'stale load' };
    const msg = (err && err.message) ? err.message : String(err);
    console.warn('[loadSessionHistoryToOverlay] IPC invoke threw:', err);
    if (!incremental && showHistoryError(msg)) {
      /* 已知问题：报错卡片已就地给出修复按钮 */
    } else if (!incremental) {
      showPlaceholder(
        '加载历史失败：' + msg + ' — '
        + '<a href="#" data-action="switch-to-pty">切到 PTY 视图查看终端</a>'
      );
    } else showRefreshError(msg);
    return { mounted: 0, error: msg };
  }
  if (isStaleLoad()) return { mounted: 0, error: 'stale load' };
  // 休眠时按旧编号画好了卡，接回（就在上面这次读取里）才换新编号：共享后台会话的卡片编号带着会话编号，
  // 同一轮读回来编号全变，叠在旧卡上就显示两遍。整页重读，换掉旧卡。
  if (incremental && !opts.older && !cardHistoryViews.continues(sessions.get(sessionId) || viewSession)) {
    return reloadWholePage(optimisticCards());
  }
  container.querySelector(':scope > .card-history-status')?.remove();
  let transcriptPathChanged = false;
  if (result && result.transcriptPath && session && session.transcriptPath !== result.transcriptPath) {
    session.transcriptPath = result.transcriptPath;
    transcriptPathChanged = true;
    if (typeof schedulePersist === 'function') schedulePersist();
  }
  if (result && typeof result.parseMs === 'number' && result.parseMs > 150) {
    console.warn('[loadSessionHistoryToOverlay] slow parse', {
      sessionId,
      parseMs: result.parseMs,
      transcriptPath: result.transcriptPath || transcriptPath || null,
      incremental,
    });
  }

  let turns = require('./simple-chat-display').displayChatTurns(
    (result && Array.isArray(result.turns)) ? result.turns : []);
  let nextPageState=null;
  if (paged && !result?.error) {
    // A cached session keeps its already-loaded window. The short tail refresh
    // on returning to it cannot decide whether that earlier window has more.
    if (opts.older || !incremental || (view.changed && !view.hydrated)) {
      nextPageState={more:turns.length > pageLimit || (result?.turns?.length || 0) > pageLimit,limit:pageLimit};
    }
    turns = turns.slice(-pageLimit);
  }
  if(result?.refreshedTurns?.length) {
    const refreshed=require('./simple-chat-display').displayChatTurns(result.refreshedTurns);
    const latestIds=new Set(turns.map(turn=>turn.id));
    turns=refreshed.filter(turn=>!latestIds.has(turn.id)).concat(turns);
  }
  const ipcError = (result && result.error) ? result.error : null;
  turnCardRenderer.reconcileCommandUserCards(sessionId, result?.codeagentCommandSubmissionIds, turns,
    { container, kind, deferDividers: true });
  // A streaming incremental result can land while this full parse is in
  // flight. Those cards are newer than the full snapshot and must survive the
  // authoritative history rebuild even when that snapshot does not contain
  // them yet.
  const concurrentFullCards = !incremental
    ? Array.from(container.querySelectorAll(':scope > .turn-card'))
    : [];
  const removeLoadingPlaceholder = () => {
    const placeholder = container.querySelector(':scope > .msg-overlay-placeholder');
    if (placeholder) placeholder.remove();
  };

  // 6a. error AND no turns → friendly placeholder (don't silent fail)
  if (turns.length === 0 && ipcError) {
    const transcriptPending = /(?:ENOENT|transcript (?:not found|尚未)|rollout (?:not found|尚未))/i.test(String(ipcError))
      && session && sessionRuntimeIsActive(session);
    if (transcriptPending) {
      // A newly-created Claude/Codex session can publish its transcript path
      // before the first JSONL file is physically created. That is a normal
      // startup state, not a user-actionable history failure. Terminal output
      // and finite settle retries will refresh this projection once the file
      // exists; never expose the temporary absolute path as a scary error.
      if (!incremental && concurrentFullCards.length === 0) {
        showPlaceholder(`${isCodexKind(kind) ? 'Codex' : 'Claude'} 正在准备首个结构化内容…`);
      } else if (!incremental) {
        removeLoadingPlaceholder();
      }
      return { mounted: concurrentFullCards.length, error: null, pending: true };
    }
    // Spec 3 · W11：transcript not found 通常是 session 创建后从未发过消息（无 ccSessionId 写入）。
    // 不是 bug，是 expected。文案明示让 user 不再误以为"卡片视图坏了"。
    let txt;
    if (ipcError === 'transcript not found') {
      const ccSid = ccSessionId || (session && session.ccSessionId);
      txt = ccSid
        ? `会话尚未产生历史（transcript 文件可能已被移走或删除：${ccSid.slice(0, 8)}…）`
        : '此会话从未发送过消息，无对话历史可显示';
    } else if (isCodexKind(kind) && ipcError === 'codex rollout not found') {
      const attempt = Number.isInteger(opts.codexRetryAttempt) ? opts.codexRetryAttempt : 0;
      if (attempt < 6) {
        scheduleCodexHistoryRetry(sessionId, attempt, { incremental });
        txt = '正在绑定 Codex 历史（resume 后通常需要几秒）';
      } else {
        txt = '加载历史失败：Codex rollout 尚未绑定或已被移动';
      }
    } else {
      txt = '加载历史失败：' + ipcError;
    }
    if (!incremental && concurrentFullCards.length === 0 && ipcError && showHistoryError(ipcError)) {
      /* 已知问题：报错卡片已就地给出修复按钮 */
    } else if (!incremental && concurrentFullCards.length === 0) {
      showPlaceholder(
        txt + ' — '
        + '<a href="#" data-action="switch-to-pty">切到 PTY 视图查看终端</a>'
      );
    } else if (!incremental) {
      removeLoadingPlaceholder();
    }
    if (incremental) showRefreshError(ipcError);
    return { mounted: 0, error: ipcError };
  }

  // 6b. no turns, no error → fresh session
  if (turns.length === 0) {
    if (window._codexHistoryRetryState) {
      const st = window._codexHistoryRetryState.get(sessionId);
      if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
      window._codexHistoryRetryState.delete(sessionId);
    }
    // A successful empty refresh can recover an earlier startup placeholder.
    // Leave an already-rendered welcome and all optimistic/live cards intact.
    if (!incremental || container.querySelector(':scope > .msg-overlay-placeholder:not(.session-welcome)')) {
      if (!container.querySelector(':scope > .turn-card')) {
        container.innerHTML = require('./session-welcome').renderSessionWelcome(session, escapeHtml);
      } else {
        removeLoadingPlaceholder();
      }
    }
    // 空 session 也算 hydrated:已经确认"历史为空",后续 turn-complete 走增量
    // 挂卡 + 250ms 补全 reload 即可,不必再触发全量。否则首条消息发出后,
    // mountOptimisticUserCard 把 placeholder 隐藏,turn-complete 又看到 hydrated=null
    // 反而触发全量 reload → 闪烁。
    if (!incremental) _cardHistoryHydratedSid = sessionId;
    if (!opts.incremental || view.hydrated) cardHistoryViews.markHydrated(sessions.get(sessionId) || viewSession);
    return { mounted: concurrentFullCards.length, error: null };
  }

  // 6c. mount each turn; pass kind through opts so renderTurnCard picks it up.
  if (window._codexHistoryRetryState) {
    const st = window._codexHistoryRetryState.get(sessionId);
    if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  // Use a default kind 'claude' if session lookup failed but main.js still
  // returned turns — they came from a Claude transcript by definition.
  const mountKind = kind || 'claude';
  const fullTurnIds = !incremental ? new Set(turns.map(turn => turn && turn.id).filter(Boolean)) : null;
  const concurrentExtraCards = !incremental
    ? concurrentFullCards.filter(card => !fullTurnIds.has(card.dataset.turnId))
    : [];
  if (incremental) removeLoadingPlaceholder();
  // 2026-05-06 maintainer scroll-respect-user (Codex 多方审查发现):
  //   incremental=true 路径(streaming partial-update throttle)反复触发本函数,
  //   末尾的 batch scrollIntoView 没 guard → 用户上翻历史时仍被拍回底部。
  //   incremental=false(切 session): line 2179 已清 container.innerHTML='' →
  //     scrollTop=0/scrollHeight=0 → helper 自然返回 true → 初次加载行为不退化。
  //   incremental=true(throttle reload): container 保留旧内容 → 反映用户真实位置。
  const _batchWasAtBottom = forceScrollBottom || (incremental ? _isCardOverlayAtBottom(container) : overlayScrollBeforeLoad.wasAtBottom);
  let mounted = 0;
  let lastCardEl = null;
  let batchStarted = performance.now();
  let shownIds = null;
  const turnsBeforeMount = new Map(window._sessionTurns);
  const cardIdsBeforeMount = incremental && !opts.older
    ? new Set(Array.from(container.querySelectorAll(':scope > .turn-card'), card => card.dataset.turnId))
    : null;
  const staging = !incremental || opts.older ? document.createElement('div') : null;
  const mountTurns = turns;
  // 增量刷新里新出现、但比已显示卡片更早的一张（典型：手机发的话——电脑没有占位卡，
  // 实时刷新又只看最后几张），要插在它后面那张已显示卡片之前，不能落到末尾打乱顺序。
  const insertBeforeById = new Map();
  if (incremental && !opts.older) {
    let laterCard = null;
    for (let i = mountTurns.length - 1; i >= 0; i--) {
      const id = mountTurns[i] && mountTurns[i].id;
      if (!id) continue;
      const shown = container.querySelector(`:scope > .turn-card[data-turn-id="${CSS.escape(id)}"]`);
      if (shown) laterCard = shown;
      else if (laterCard) insertBeforeById.set(id, laterCard);
    }
  }
  for (const turn of mountTurns) {
    // 页面上已有哪些卡：每批（让出主线程后）只收一次，不为每张新卡把整页查一遍。
    if (staging && !shownIds) shownIds = new Set(Array.from(container.children, node => node.classList.contains('turn-card') ? node.dataset.turnId : ''));
    // Loading older pages must not overwrite a newer streaming card which
    // arrived while the history request was in flight.
    // 以页面上真有这张卡为准：上次加载途中切走会话，卡已登记却没放进页面，只看登记会一直漏掉它们。
    if(opts.older && shownIds.has(turn.id))continue;
    if (!incremental && window._sessionTurns.has(turn.id)
        && window._sessionTurns.get(turn.id) !== turnsBeforeMount.get(turn.id)) continue;
    const existing = !!staging && shownIds.has(turn.id);
    const cardEl = mountSessionTurnCard(sessionId, turn, { kind: mountKind, container: existing ? container : staging || container,
      before: staging ? null : insertBeforeById.get(turn.id) || null, deferOptimisticReconcile: !!staging });
    if (cardEl) {
      mounted++;
      lastCardEl = cardEl;
    }
    // Yield between complete cards, preserving all Markdown and tool content.
    // Check ownership after every yield so rapid navigation cannot append an
    // old session's remaining cards into the newly selected conversation.
    if (staging && performance.now() - batchStarted >= 12) {
      await new Promise(resolve => {
        let frame;
        const timer = setTimeout(() => { cancelAnimationFrame(frame); resolve(); }, 40);
        frame = requestAnimationFrame(() => { clearTimeout(timer); setTimeout(resolve, 0); });
      });
      if (isStaleLoad()) return {mounted, error: 'stale load'};
      batchStarted = performance.now();
      shownIds = null;
    }
  }
  const pageBeforeStaging = opts.older ? Array.from(container.querySelectorAll(':scope > .turn-card')) : null;
  if (staging) {
    const fragment = document.createDocumentFragment();
    // 挂卡途中别的刷新可能已把同一张卡放进页面：以页面上的为准，不放第二张。
    const onPage = new Set(Array.from(container.children, node => node.dataset.turnId).filter(Boolean));
    fragment.append(...Array.from(staging.children).filter(card => !onPage.has(card.dataset.turnId)));
    container.insertBefore(fragment, container.querySelector(':scope > .turn-card,:scope > .streaming-indicator'));
    removeLoadingPlaceholder();
    // staging 内看不到主界面的临时卡；提交成功后再认领，concurrentExtraCards 就不会把它留回去。
    turnCardRenderer.reconcileOptimisticUserCards(sessionId, turns, { container, kind: mountKind });
  }
  turnCardRenderer.refreshCardActions();
  if (staging) turnCardRenderer.scheduleModelLoads();
  turnCardRenderer.reconcileCommandUserCards(sessionId, result?.codeagentCommandSubmissionIds, turns,
    { container, kind: mountKind });
  if(nextPageState)Object.assign(pageState,nextPageState);
  cardHistoryPager.render(sessionId, container);
  if ((transcriptPathChanged || nextPageState) && sessionId === activeSessionId && typeof cardQuestionNavigator !== 'undefined') {
    cardQuestionNavigator.scheduleRefresh();
  }

  if (!incremental || opts.older || session?.runtimeBackend === 'claude-stream-json') {
    // Mounting dedups existing concurrent cards but may leave them ahead of old
    // history. Reorder the authoritative full snapshot first, then append only
    // genuinely newer concurrent cards. Cards removed by optimistic/provisional
    // dedup are intentionally skipped here.
    // One lookup table instead of a selector scan per card: this block runs on every older page.
    const cardById=new Map();
    for(const card of container.querySelectorAll(':scope > .turn-card[data-turn-id]')) if(!cardById.has(card.dataset.turnId))cardById.set(card.dataset.turnId,card);
    const currentCards=Array.from(container.querySelectorAll(':scope > .turn-card'));
    const snapshotCards=turns.map(turn=>turn?.id && cardById.get(turn.id)).filter(Boolean);
    // 刚被认领的临时提问用它的正式卡占原位：之前执行的命令留在它前面，之后到的回答排在它后面。
    const desiredCards=opts.older ? require('./older-page-order').orderOlderPage(pageBeforeStaging.map(card=>card.parentNode===container ? card : cardById.get(card.dataset.claimedBy)).filter(Boolean),snapshotCards)
      : snapshotCards.concat(concurrentExtraCards.filter(card=>card.parentNode===container));
    const alreadyOrdered=desiredCards.length===currentCards.length && desiredCards.every((card,i)=>card===currentCards[i]);
    const selection=window.getSelection();
    const savedSelection=selection?.rangeCount && container.contains(selection.anchorNode) && container.contains(selection.focusNode)
      ? {anchor:selection.anchorNode,anchorOffset:selection.anchorOffset,focus:selection.focusNode,focusOffset:selection.focusOffset} : null;
    const streamingTail = container.querySelector(':scope > .streaming-indicator');
    const placeBeforeStreamingTail = (card) => {
      if(alreadyOrdered)return;
      if (!card || card.parentNode !== container) return;
      if (streamingTail && streamingTail.parentNode === container) {
        container.insertBefore(card, streamingTail);
      } else {
        container.appendChild(card);
      }
    };
    for (const card of opts.older ? desiredCards : snapshotCards) placeBeforeStreamingTail(card);
    let lastConcurrentCard = null;
    for (const card of concurrentExtraCards) {
      placeBeforeStreamingTail(card);
      if (card.parentNode === container) lastConcurrentCard = card;
    }
    if (lastConcurrentCard) lastCardEl = lastConcurrentCard;
    if(savedSelection && savedSelection.anchor.isConnected && savedSelection.focus.isConnected) {
      selection.setBaseAndExtent(savedSelection.anchor,savedSelection.anchorOffset,savedSelection.focus,savedSelection.focusOffset);
    }
  }

  if(incremental && session?.runtimeBackend==='acp' && turns.length) {
    // ACP can acknowledge on its first delta. A full-history hydration may
    // therefore overlap a live user card. Reconcile the native snapshot order
    // instead of leaving the replaced optimistic card behind its answer.
    // 负责人 #101：按回合时间稳定排序（同一时刻用户卡在前）。原来按「这次快照之前 / 之后」两段摆，
    // 命令卡（/compact 等 Hub 命令记录，不在原生快照里）会把后发的问答分到命令和它的结果之间。
    const current=Array.from(container.querySelectorAll(':scope > .turn-card'));
    const snapshot=new Map(turns.map(t=>[t.id,t]));
    const ordered=require('./acp-card-order').orderAcpCards(current,
      // 乐观用户卡（刚发出、还没进原生快照）用它的发送时刻排序，不被当成没有时间的卡（复审 P1-3）。
      card=>(snapshot.get(card.dataset.turnId) || window._sessionTurns?.get(card.dataset.turnId))?.ts || Number(card.dataset.submittedAt) || undefined,
      card=>card.classList.contains('user') ? 'user' : 'assistant');
    if(ordered.some((card,i)=>card!==current[i])) {
      const selection=window.getSelection();
      const saved=selection?.rangeCount && container.contains(selection.anchorNode) && container.contains(selection.focusNode)
        ? {a:selection.anchorNode,ao:selection.anchorOffset,f:selection.focusNode,fo:selection.focusOffset}:null;
      const tail=container.querySelector(':scope > .streaming-indicator');
      for(const card of ordered)container.insertBefore(card,tail);
      if(saved && saved.a.isConnected && saved.f.isConnected)selection.setBaseAndExtent(saved.a,saved.ao,saved.f,saved.fo);
    }
  }

  // 2026-09-26：首屏只挂一轮的最后几张卡（最近几条进展 + 结果），实时刷新拿回的是
  // 整轮。本轮更早的进展是新卡，一律追加就会落到结果下面。新卡按快照顺序插到
  // 下一张已在页面上的卡之前；只有真正更新的卡才留在末尾。已有卡的位置不动。
  if (cardIdsBeforeMount && cardIdsBeforeMount.size && turns.length) {
    require('./card-snapshot-order').placeNewCardsInSnapshotOrder(container, turns.map(turn => turn && turn.id),
      cardIdsBeforeMount, id => container.querySelector(`:scope > .turn-card[data-turn-id="${CSS.escape(id)}"]`));
  }

  require('./conversation-message-view').syncResponseGroups(container);
  // 相邻团队消息先同步分好组，再量高度、恢复滚动位置：否则按未分组的高度算，分组后视线会跳（renderer/notice-groups.js）。
  window._noticeGroups?.apply(container);
  // 清爽视图的卡片加工原本排在下一帧，会改卡高：先做完再量高度、恢复阅读位置，否则加载完画面会跳。
  window.__hubCardViewStyle?.settle?.();
  cardContentSkip().sweep();
  // Single bottom-scroll AFTER loop (don't autoScroll per mount — N reflows = jitter)
  // — 仅当 batch 开始前用户在底部才滚(scroll-respect-user)
  if (container._cardFollowController) {
    cardFollowScroll.restore(followSnapshot);
    continueLandingWithOlderCards(sessionId, container);
  } else if (lastCardEl && _batchWasAtBottom) {
    try {
      lastCardEl.scrollIntoView({ behavior: 'auto', block: 'end' });
    } catch {
      container.scrollTop = container.scrollHeight;
    }
    // scrollIntoView(block:end) 会把最后一张卡对齐，却不包含 overlay 的底部 padding，
    // 显式侧栏导航仍会留下约 20px 缝隙。强制请求要贴到真正的 scrollHeight 尾端；
    // 下一帧再钉一次，覆盖 markdown/KaTeX 在首帧完成后的轻微高度变化。
    if (forceScrollBottom) {
      const pinOverlayToBottom = () => { container.scrollTop = container.scrollHeight; };
      pinOverlayToBottom();
      requestAnimationFrame(pinOverlayToBottom);
    }
  } else if (!incremental && !_batchWasAtBottom) {
    container.scrollTop = Math.min(
      overlayScrollBeforeLoad.top,
      Math.max(0, container.scrollHeight - container.clientHeight),
    );
  }

  // Mark history as hydrated for this session (non-incremental full load only)
  if (!incremental && mounted > 0) {
    _cardHistoryHydratedSid = sessionId;
  }
  if (mounted > 0 && (!opts.incremental || view.hydrated)) cardHistoryViews.markHydrated(sessions.get(sessionId) || viewSession);

  if (sessionId === activeSessionId) replyReturnAnchor.apply(sessionId);
  _updateStreamingIndicator(sessionId);
  return { mounted, error: null };
}
window._loadSessionHistoryToOverlay = loadSessionHistoryToOverlay;
function cardContentSkip() {
  if (!_cardContentSkip) _cardContentSkip = require('./card-content-skip').createCardContentSkip({ overlay: document.getElementById('msg-overlay'), window });
  return _cardContentSkip;
}
window._cardContentSkip = cardContentSkip;
const cardHistoryPager = require('./card-history-pager').createCardHistoryPager({
  document, activeId: () => activeSessionId, load: loadSessionHistoryToOverlay,
  onUserOlder: id => { if (id === activeSessionId) cardFollowScroll.pause(); },
});
cardHistoryPager.bind(document.getElementById('msg-overlay'));

ipcRenderer.on('prompt-submitted-event', (_event, payload) => {
  onPromptSubmittedFromTranscriptEvent(payload);
});

ipcRenderer.on('turn-started-event', (_event, payload) => {
  // Reuse the ordered prompt/completion reducer, but keep the transport event
  // distinct: task_started may represent an automatic /goal continuation and
  // therefore has no user-authored preview text.
  onPromptSubmittedFromTranscriptEvent({
    ...(payload || {}),
    text: '',
    submittedAt: payload && payload.startedAt,
  });
});

ipcRenderer.on('turn-aborted-event', (_event, payload) => {
  const { hubSessionId, abortedAt, turnId, kind } = payload || {};
  const session = sessions.get(hubSessionId);
  // PTY Claude 的 Esc 中断只能从 transcript 的中断标记得知（没有 Stop hook）。
  const ptyClaude = !!session && isClaudeRuntimeSession(session) && session.runtimeBackend !== 'claude-stream-json';
  if (!hubSessionId || (!isTranscriptCliKind(kind) && !ptyClaude)) return;
  if (!session || session.status === 'dormant') return;
  const transition = applyTurnAborted(session, { abortedAt, turnId });
  if (!transition.applied) return;
  clearCodexCardWorking(hubSessionId);
  if (ptyClaude) {
    session._agentWorking = null;
    session._runSource = null;
    session._claudeBackgroundTasks = [];
    session.currentCardActivity = null;
    disarmPtyBurstFallback(session, transition.at);
  }
  observeSessionRuntime(session, {
    state: RUNTIME_IDLE,
    source: 'codex-turn-aborted',
    confidence: CONFIDENCE_AUTHORITATIVE,
    // 观察时刻取收到事件的时间：事件本身的时刻常早于终端输出触发的弱观察，按它算会被判成过期。
    observedAt: Math.max(transition.at, Date.now()),
    turnId,
    reason: 'turn-aborted',
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
});

ipcRenderer.on('turn-failed-event', (_event, payload) => {
  const { hubSessionId, failedAt, turnId, kind, message, occurrenceId } = payload || {};
  // 以及 CodeAgent 屏幕上的会话级报错（core/codeagent-screen-error.js）。
  const cliExited = isCodeAgentKind(kind) && (payload.signalSource === 'cli-exited-to-shell' || payload.signalSource === 'codeagent-screen-error');
  if (!hubSessionId || (!isTranscriptCliKind(kind) && !cliExited)) return;
  const session = sessions.get(hubSessionId);
  if (!session || session.status === 'dormant') return;
  const normalized = detectStreamDisconnect(message);
  if (normalized) {
    raiseStreamDisconnectFailure(hubSessionId, {
      ...normalized,
      occurrenceId: occurrenceId || `${turnId || 'unknown-turn'}:${failedAt || Date.now()}`,
      turnId: turnId || null,
    }, {
      observedAt: failedAt,
      authoritative: true,
    });
    return;
  }

  const failureOccurrenceId = occurrenceId || `${turnId || 'unknown-turn'}:${failedAt || Date.now()}`;
  if (session._lastTranscriptFailureOccurrenceId === failureOccurrenceId) return;
  session._lastTranscriptFailureOccurrenceId = failureOccurrenceId;
  const at = Number(failedAt) || Date.now();
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && at >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = at - runStartedAt;
  }
  session.runStartedAt = null;
  session.lastError = String(message || '本轮执行失败（没有拿到具体原因）').slice(0, 1000);
  // 输入框上方那条细提示的「详情」用（core/session-status-summary.js 的 failure）；同一会话只留最新一次。
  session.lastFailure = {
    kind: payload.signalSource === 'cli-exited-to-shell' ? 'cli-exited' : 'turn-failed',
    at,
    message: session.lastError,
    tail: Array.isArray(payload.exitTail) ? payload.exitTail.map(line => String(line).slice(0, 160)).slice(-4) : [],
  };
  if (cliExited) {
    session.codeagentTrustedRepoRequired = !!payload.trustedRepoRequired;
    session.codeagentTrustedRepoFailedAt = payload.trustedRepoRequired ? at : null;
  }
  clearSessionAttention(session);
  if (isCodexKind(session.kind)) clearCodexCardWorking(hubSessionId);
  observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: 'codex-task-complete-error',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: at,
    startedAt: runStartedAt,
    completedAt: at,
    turnId,
    reason: payload.errorInfo || 'codex-turn-error',
    evidence: session.lastError,
  });
  _updateStreamingIndicator(hubSessionId);
  if (payload.trustedRepoRequired) window.MeetingRoom?.refreshNativeCancellation?.(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
});

ipcRenderer.on('background-work-event', (_event, payload) => {
  onKimiBackgroundWorkEvent(payload);
});

// === Spec 2 v1.0.0 · S6 turn-complete-event listener ===
// main.js (S3) broadcasts 'turn-complete-event' whenever an assistant turn
// finishes streaming. Append the just-completed turn as a card to #msg-overlay
// for the active Claude/Codex session in card view.
//
// Skip conditions (each is a multi-instance / multi-view safety guard):
//   - meetingId truthy → AI 群聊 has its own card pipeline (renderer/meeting-room.js)
//   - hubSessionId !== activeSessionId → other sessions' new turns shouldn't pop
//     up under the active session's overlay
//   - currentView !== 'card' → PTY view doesn't use the overlay; building DOM
//     nobody sees is wasteful
//
// Why re-invoke parse-session-transcript instead of trusting payload.text:
//   The S3 payload only carries plain text. The structured turn (thinking,
//   toolCalls, model, stopReason, usage, id, ts) lives in the JSONL transcript
//   and is parsed by S1's parse-session-transcript. Calling it with limit:1
//   fromTail:true returns the just-completed turn fully structured. Fallback to
//   payload-only turn on IPC error keeps the user from seeing nothing.
ipcRenderer.on('turn-complete-event', async (_event, payload) => {
  const {
    hubSessionId,
    transcriptPath,
    text,
    completedAt,
    meetingId,
    kind,
    durationMs,
  } = payload || {};

  onReplyCompleteFromTranscriptEvent(payload);
  const completedSession = sessions.get(hubSessionId);
  if (completedSession) composerWaits.progress(hubSessionId, Number(completedAt));
  if (completedSession?.codeagentTrustedRepoRequired && Number(completedAt) >= Number(completedSession.codeagentTrustedRepoFailedAt)) {
    completedSession.codeagentTrustedRepoRequired = false;
    completedSession.codeagentTrustedRepoFailedAt = null;
    _updateStreamingIndicator(hubSessionId);
    window.MeetingRoom?.refreshNativeCancellation?.(hubSessionId);
  }

  if (!meetingId && window.WorkspaceController) {
    void window.WorkspaceController.maybePromptSessionArchive(hubSessionId);
  }

  // 1. AI 群聊 path — meeting-room.js handles its own card rendering
  if (meetingId) return;
  replyReturnAnchor.replyFinished(hubSessionId);

  // 2. multi-session safety — only render for currently active session
  if (hubSessionId !== activeSessionId) return;

  // 3. only render in card view (PTY view doesn't use msg-overlay)
  if (currentView !== 'card') {
    // The visible CLI still needs the completed turn's measurement. Read
    // one structured reply on this existing event; no timer or card mount.
    try {
      const result = await ipcRenderer.invoke('parse-session-transcript', {
        hubSessionId, transcriptPath, kind: kind || sessions.get(hubSessionId)?.kind,
        opts: { limit: 1, fromTail: true },
      });
      if (!result?.error) for (const turn of result?.turns || []) turnSpeedDisplay.observe(hubSessionId, turn);
    } catch (error) { console.warn('[turn-speed] completed measurement unavailable:', error.message); }
    return;
  }

  // 4. If history was never fully hydrated for this session, trigger backfill
  //    before appending the single new turn. Use explicit state flag instead of
  //    DOM placeholder detection — placeholder can be removed by optimistic card
  //    (mountOptimisticUserCard) before we get here, breaking the old check.
  if (_cardHistoryHydratedSid !== hubSessionId) {
    if (typeof loadSessionHistoryToOverlay === 'function') {
      try {
        const r = await loadSessionHistoryToOverlay(hubSessionId);
        if (r && r.mounted > 0) {
          _cardHistoryHydratedSid = hubSessionId;
          // 全量 reload 已经把最新 turn 也挂上去了(fromTail+limit:50 含末条),
          // 不必再走下面的 limit:1 IPC + mount(dedup 会跳过,但浪费一次 IPC)。
          return;
        }
      } catch (err) {
        console.warn('[turn-complete-event] history backfill failed:', err);
      }
    }
  }

  // 5. 挂完 limit:1 增量卡后,立即 trigger incremental reload 兜底:
  //    2026-05-24 maintainer — 原版 setTimeout 350ms debounce 被 race 失效（隔离 Hub
  //    stress-3 实测：禁用 setTimeout 后 cards 卡在残缺数量持久化）。改成立即
  //    触发 + Promise 级 in-flight guard：每 turn-complete 至多 1 个 backfill
  //    在跑且必定执行，不再被 timer cancel/clear 取消。incremental=true 时
  //    mountSessionTurnCard 内 dedup 保证不重复挂卡,只把增量分支漏掉的旧 turn
  //    补回来。
  const scheduleBackfill = () => {
    if (_turnCompleteBackfillTimers.has(hubSessionId)) return; // in-flight guard
    if (hubSessionId !== activeSessionId || currentView !== 'card') return;
    if (typeof loadSessionHistoryToOverlay !== 'function') return;
    const p = loadSessionHistoryToOverlay(hubSessionId, { incremental: true })
      .catch(err => console.warn('[turn-complete backfill] incremental reload failed:', err))
      .finally(() => _turnCompleteBackfillTimers.delete(hubSessionId));
    _turnCompleteBackfillTimers.set(hubSessionId, p);
  };

  try {
    const r = await ipcRenderer.invoke('parse-session-transcript', {
      hubSessionId,
      transcriptPath,
      opts: { limit: 1, fromTail: true },
    });
    if (hubSessionId !== activeSessionId || currentView !== 'card') return;
    // 全量加载还挂在离屏 staging 里时，直接挂卡看不到它们；交给排队的增量回填。
    if (window._cardFullLoadBySid?.has(hubSessionId)) { scheduleBackfill(); return; }

    if (r && !r.error && Array.isArray(r.turns) && r.turns.length > 0) {
      // got the structured turn from S1 parser
      const turn = r.turns[0];
      // turn-complete should always be assistant; defend against future broadcast scope changes
      if (turn.role !== 'assistant') return;
      // Dedup: skip if turn already mounted (race with loadSessionHistoryToOverlay)
      if (window._sessionTurns && window._sessionTurns.has(turn.id)) {
        scheduleBackfill();
        return;
      }
      if (document.querySelector('.turn-card[data-turn-id="' + CSS.escape(turn.id) + '"]')) {
        scheduleBackfill();
        return;
      }
      mountSessionTurnCard(hubSessionId, turn, { kind, autoScroll: true });
      scheduleBackfill();
      return;
    }

    // transcript 还没落盘（Codex rollout 尤其常见）时的兜底卡。
    // 它的 id 是合成的 `turn-<时间戳>`，与 transcript 里真实 turn 的 id 毫无关系——
    // 紧接着 scheduleBackfill 重新解析、用真实 id 再挂一次，dedup 拦不住，
    // 于是同一条回答出现两遍（用户反馈的"回答卡片重复"）。
    // 解法与 optimistic user card 同款：打上 provisional 标记，真卡到达时顶掉它。
    const fallbackTurn = {
      id: 'turn-' + (completedAt || Date.now()),
      role: 'assistant',
      text: text || '',
      ts: completedAt || Date.now(),
      tsEnd: completedAt || Date.now(),
      kind,
      stopReason: isCodexKind(kind) ? 'task_complete' : 'end_turn',
      durationMs: Number.isFinite(Number(durationMs)) ? Number(durationMs) : undefined,
      toolCalls: (() => {
        const active = sessions.get(hubSessionId);
        return active && Array.isArray(active.liveToolActivities)
          ? active.liveToolActivities.slice(-24)
          : [];
      })(),
    };
    // Dedup: skip if turn already mounted (race with loadSessionHistoryToOverlay)
    if (window._sessionTurns && window._sessionTurns.has(fallbackTurn.id)) {
      scheduleBackfill();
      return;
    }
    if (document.querySelector('.turn-card[data-turn-id="' + CSS.escape(fallbackTurn.id) + '"]')) {
      scheduleBackfill();
      return;
    }
    const fallbackEl = mountSessionTurnCard(hubSessionId, fallbackTurn, { kind, autoScroll: true });
    if (fallbackEl) {
      fallbackEl.dataset.provisional = 'true';
      fallbackEl.dataset.provisionalText = fallbackTurn.text || '';
    }
    scheduleBackfill();
  } catch (err) {
    console.warn('[turn-complete-event] failed to render new turn:', err);
  }
});

function wrapPathLinksInElement(rootEl, opts = {}) {
  if (!rootEl) return;
  const cwd = opts.cwd || getSessionCwd(opts.sessionId || activeSessionId) || null;
  // marked 已经生成的 <a> 过去会被下面的 TreeWalker 故意跳过，因此
  // [报告](C:\path\report.md) 只剩“报告”文字，且点击绕过 Hub。本地 href
  // 先升级成统一 rt-file-link；网页 URL 仍保持标准 Markdown 链接语义。
  for (const a of rootEl.querySelectorAll('a[href]:not(.rt-file-link)')) {
    if (a.closest('button, textarea, input, select')) continue;
    const local = classifyLocalPathHref(a.getAttribute('href') || '', cwd);
    if (!local) continue;
    a.classList.add('rt-file-link');
    a.setAttribute('data-path', local.openPath);
    if (cwd) a.setAttribute('data-cwd', cwd);
    a.setAttribute('href', '#');
    a.title = local.openPath === local.displayPath
      ? local.openPath
      : `打开 ${local.openPath}（CLI 原文：${local.displayPath}）`;
    // 本地路径不能像网页 URL 那样只显示描述文字，否则卡片会丢失 CLI 中
    // 真正的路径信息。显示原始 destination，data-path 则使用纠错后的路径。
    a.textContent = local.displayPath;
  }
  const SKIP_TAGS = new Set(['A', 'SCRIPT', 'STYLE', 'BUTTON', 'TEXTAREA', 'INPUT', 'SELECT']);
  if (opts.skipCodeBlocks) SKIP_TAGS.add('PRE');
  const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentNode;
      while (p && p !== rootEl) {
        // 公式（KaTeX 渲染结果）里的文字不当路径（共享盘查到后补链接时，公式已经渲染过）。
        if (p.nodeType === 1 && (SKIP_TAGS.has(p.tagName) || p.tagName === 'math' || p.tagName === 'MATH' || p.classList?.contains('katex'))) return NodeFilter.FILTER_REJECT;
        p = p.parentNode;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const targets = [];
  let node;
  // Share paths are resolved in the background (see path-candidates.js); this
  // element is wrapped again once one of them turns out to exist.
  // 每次包装最多做 64 次同步磁盘查询：长回答/大日志里每个词都可能被当相对路径去查盘，
  // 不设上限会卡住主线程；预算用完后靠后的相对路径不再变成链接。
  const pathOpts = { onNetworkPending: () => _rememberNetworkPendingWrap(rootEl, opts), statBudget: opts.statBudget || { remaining: 64 } };
  while ((node = walker.nextNode())) {
    const text = normalizeMarkdownPathBreaks(node.nodeValue);
    const candidates = collectPathCandidates(text, cwd, pathOpts);
    if (candidates.length > 0) targets.push({ textNode: node, text, candidates });
  }
  for (const { textNode, text, candidates } of targets) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const c of candidates) {
      if (c.start < last) continue;
      if (c.start > last) frag.appendChild(document.createTextNode(text.slice(last, c.start)));
      const a = document.createElement('a');
      a.className = 'rt-file-link';
      a.setAttribute('data-path', c.openPath);
      if (cwd) a.setAttribute('data-cwd', cwd);
      a.title = c.openPath;
      a.textContent = text.slice(c.start, c.end + 1);
      frag.appendChild(a);
      last = c.end + 1;
    }
    if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
    textNode.parentNode.replaceChild(frag, textNode);
  }
}
window.wrapPathLinksInElement = wrapPathLinksInElement;
onNetworkPathResolved(() => {
  const pending = [..._networkPendingWraps];
  _networkPendingWraps.clear();
  for (const [element, wrapOpts] of pending) {
    if (element.isConnected) wrapPathLinksInElement(element, wrapOpts);
  }
});

// rt-file-link click → openPreviewPanel (only for cards inside .msg-overlay,
// don't conflict with meeting-room.js handler which targets its own scope)
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a.rt-file-link');
  if (!a) return;
  if (!a.closest('.msg-overlay')) return;
  e.preventDefault();
  e.stopPropagation();
  const path = a.dataset.path;
  const ownerCwd = a.dataset.cwd || getSessionCwd(activeSessionId);
  if (path) openPathInHub(path, { cwd: ownerCwd, requireExistsForRel: false });
}, true);

// === Spec 1 v0.9.0 · D5 操作按钮 click ===
function getTurnFromCard(cardEl) {
  const memberView = cardEl?.closest('[data-group-member]')?._memberView;
  if (memberView) return memberView.turns.get(cardEl.dataset.turnId) || null;
  if (cardEl?.closest('[data-split-secondary]')) return sessionSplit?.secondary()?.turns.get(cardEl.dataset.turnId) || null;
  if (!cardEl || !window._sessionTurns) return null;
  return window._sessionTurns.get(cardEl.dataset.turnId);
}

// 卡片上的操作必须作用于「这张卡片所属的会话」，而不是全局激活的那个。
//
// 2026-07-28 串台事故：用户在群聊 A 里单独打开 Kimi 的卡片视图、对着一张历史
// 卡片重发提问，消息却发到了群聊 B 的 Claude —— 因为 resend / regen /
// prompt-inspect 三处都直接取全局 activeSessionId。只要用户上一次交互把焦点
// 落在别的会话上，卡片操作就会打到错误的 CLI，而且两边界面都看不出异常。
//
// turn-card-renderer 早就把 sessionId 存进了 cardEl.dataset.sessionId
// （见该文件 rerenderTurn 附近的注释），这里以它为准；只有实在拿不到才退回
// 全局值。
function getCardSessionId(cardEl) {
  const own = cardEl && cardEl.dataset && cardEl.dataset.sessionId;
  if (own) return own;
  return (typeof activeSessionId !== 'undefined' && activeSessionId)
    || (typeof currentSessionId !== 'undefined' && currentSessionId)
    || null;
}

// 卡片引用（2026-11-20，card-quote.js）：整卡或选中片段放进「这张卡所属会话」的输入框。
// 输入框归属沿用 edit-resend 的判断：卡片不属于当前会话时拒绝，避免引用串到别的会话。
function resolveComposerForCard(card) {
  const groupMember = card.closest('[data-group-member]');
  if (groupMember) return document.getElementById('mr-input-box');
  const cardSid = getCardSessionId(card);
  const liveSid = card.closest('[data-split-secondary]') ? sessionSplit?.secondary()?.sessionId
    : (typeof activeSessionId !== 'undefined' && activeSessionId) || null;
  if (cardSid && liveSid && String(cardSid) !== String(liveSid)) return null;
  return card.closest('.terminal-panel')?.querySelector('.floating-input-box') || null;
}

function quoteCardIntoComposer(card, text, { partial = false } = {}) {
  const inputEl = card && resolveComposerForCard(card);
  if (!inputEl) {
    showPreviewNotice('找不到这张卡片所属会话的输入框，先切到该会话再引用。', 'error');
    return { ok: false };
  }
  const turn = getTurnFromCard(card);
  const source = {
    who: card.querySelector('.turn-who')?.textContent || '',
    role: turn?.role || (card.classList.contains('user') ? 'user' : 'assistant'),
    ts: turn?.ts,
    partial,
  };
  const result = cardQuote.insertQuoteIntoComposer(inputEl, { text, source }, { document, window, pasteChips });
  if (!result.ok) showPreviewNotice(result.error || '没有可引用的文字。', 'error');
  return result;
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.ta-btn');
  if (!btn) return;
  const card = btn.closest('.turn-card');
  if (!card || !card.closest('.msg-overlay')) return;
  // 刚发出、会话还没确认的临时气泡卡不进轮次表；发送卡住时它会一直挂着，
  // 正是用户最想点「重发」的时候，所以查不到时用卡上存的原文顶上（2026-11-12）。
  const turn = getTurnFromCard(card)
    || (card.dataset.optimisticText ? { role: 'user', text: card.dataset.optimisticText } : null);
  if (!turn) {
    showPreviewNotice('这条消息的记录还没加载到，暂时无法操作，请稍后再试。', 'error');
    return;
  }
  const action = btn.dataset.action;

  if (action === 'dsh-fork-answer') {
    if (btn.disabled || !turn.providerTurnId || card.closest('[data-group-member], [data-split-secondary]')) return;
    const sourceSessionId=getCardSessionId(card);
    btn.disabled=true;
    showToast('正在创建独立分支会话…');
    try {
      const result=await ipcRenderer.invoke('fork-session',{sourceSessionId,dshTurnId:turn.providerTurnId});
      if(!result?.ok || !result.session?.id) return showToast(result?.message || '分支创建失败','error');
      if(activeSessionId===sourceSessionId) await selectSession(result.session.id);
    } catch { showToast('分支创建失败','error'); }
    finally {btn.disabled=false;}
    return;
  }
  if (action === 'fork-before-turn') {
    if (btn.disabled || card.closest('[data-group-member], [data-split-secondary]')) return;
    await require('./card-prefix-fork').forkBeforeTurn({ turn, session: sessions.get(getCardSessionId(card)), button: btn,
      invoke: (channel, payload) => ipcRenderer.invoke(channel, payload), notify: showToast, selectSession,
      openNewSession: () => window.WorkspaceController.openNewSessionModal({ kind: 'codeagent' }) });
    return;
  }

  if (action === 'quote') {
    // 整卡引用用原始 Markdown（列表编号、代码块、表格都在，正是模型当初写的样子）；
    // 拿不到时退回卡片上看到的正文（和「复制」同一口径）。
    const raw = turn.role === 'user' ? (turn.assistantContext?.userText ?? turn.text) : require('../core/brief-detail-split').stripDetailMarkers(turn.text);
    quoteCardIntoComposer(card, (typeof raw === 'string' && raw.trim()) ? raw
      : extractVisibleCardText(card.querySelector('.turn-body')));
    return;
  }

  if (action === 'to-web-chat') {
    if (btn.disabled) return;
    const orig = btn.textContent;
    btn.disabled = true;
    try {
      const assistantText = (typeof turn.text === 'string' && turn.text.trim())
        ? require('../core/brief-detail-split').stripDetailMarkers(turn.text)
        : copyableCardText(card.querySelector('.turn-body'));
      let userText = turn.assistantContext?.userText || '';
      if (!userText && turn.role !== 'user') {
        const owner = getCardSessionId(card);
        const cards = [...card.closest('.msg-overlay').querySelectorAll('.turn-card')]
          .filter(item => getCardSessionId(item) === owner);
        const myIdx = cards.indexOf(card);
        for (let i = myIdx - 1; i >= 0; i--) {
          if (cards[i].classList.contains('user')) {
            const uTurn = getTurnFromCard(cards[i]);
            userText = (uTurn && (uTurn.assistantContext?.userText ?? uTurn.text)) || copyableCardText(cards[i].querySelector('.turn-body'));
            break;
          }
        }
      }
      const res = await executeWebChatHandoff({ userText, assistantText });
      btn.textContent = res.ok ? '✓ 已复制' : '复制失败';
    } finally {
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1600);
    }
    return;
  }

  if (action === 'copy' || action === 'copy-image' || action === 'copy-markdown' || action === 'copy-html') {
    // 卡片头「复制 ▾」：复制（用户看到的正文，不带 markdown 围栏、工具原始块和悬停按钮）、复制为图片（整张卡片按界面像素）、
    // 复制为 Markdown（原文；用户消息剥掉 Hub 附带块，公司助理去掉出处编号）、复制为 HTML（2026-12-09）。
    // 四项与每段回复的「复制 ▾」同一份实现和同一个按钮状态机：进度与结果写在看得见的「复制」按钮上，
    // 结束即可再点，提示到时复原成「复制」，不会把上一轮的结果字样当成原文字。
    btn.closest('details.card-copy-menu')?.removeAttribute('open');
    const replyCopy = require('./reply-copy-menu');
    const body = card.querySelector('.turn-body');
    const format = ({ copy: 'text', 'copy-image': 'image', 'copy-markdown': 'markdown', 'copy-html': 'html' })[action];
    await replyCopy.copyAs(format, { el: body, captureEl: card,
      markdown: () => replyCopy.cardMarkdownSource(turn) || require('./markdown-copy').elementToMarkdown(body),
      copyText: (text, extra) => clipboardController.copyText(text, { source: 'card', silent: true, ...(extra || {}) }),
      shownBtn: card.querySelector('.turn-actions .ta-btn[data-action="copy"]') || btn,
      notify: (message, level) => showPreviewNotice(message, level), doc: document, win: window });
    return;
  }

  if (action === 'export-markdown' || action === 'export-html') {
    // 只导出这一条回答（2026-12-11）：与「复制为 Markdown / HTML」同口径，保存走整会话导出的同一个对话框，默认放会话工作目录。
    btn.closest('details.card-copy-menu')?.removeAttribute('open');
    const replyCopy = require('./reply-copy-menu');
    const body = card.querySelector('.turn-body');
    await replyCopy.exportReply(action === 'export-html' ? 'html' : 'md', { el: body,
      markdown: () => replyCopy.cardMarkdownSource(turn) || require('./markdown-copy').elementToMarkdown(body),
      save: payload => ipcRenderer.invoke('session-export:save', payload),
      cwd: sessions.get(getCardSessionId(card))?.cwd || null,
      shownBtn: card.querySelector('.turn-actions .ta-btn[data-action="copy"]') || btn,
      notify: (message, level) => showPreviewNotice(message, level) });
    return;
  }

  if (action === 'multi-select') {
    // 微信式多选：以点中的这张卡片为起点进入，随后整片卡片区的点击都变成勾选。
    if (card.closest('[data-group-member]')) card.closest('[data-group-member]')._memberView?.multiSelect.enter(card.dataset.turnId);
    else if (card.closest('[data-split-secondary]')) sessionSplit?.secondary()?.multiSelect.enter(card.dataset.turnId);
    else cardMultiSelectController.enter(card.dataset.turnId);
    return;
  }


  if (action === 'prompt-composition') {
    require('./prompt-composition-view').openPromptComposition({ turn, sessionId: getCardSessionId(card), ipc: ipcRenderer, escapeHtml });
    return;
  }

  if (action === 'prompt-inspect') {
    const sid = getCardSessionId(card);
    if (typeof window.togglePromptInspector === 'function') {
      window.togglePromptInspector(card, sid);
    }
    return;
  }

  if (action === 'resend' || action === 'regen' || action === 'retry-failed') {
    // Resend = same user prompt; regen = find prior user prompt then resend
    let promptText = null;
    if (action === 'resend') {
      promptText = turn.assistantContext?.userText ?? turn.text;
    } else {
      // regen: walk DOM up looking for prior user .turn-card
      const owner = getCardSessionId(card);
      const cards = [...card.closest('.msg-overlay').querySelectorAll('.turn-card')]
        .filter(item => getCardSessionId(item) === owner);
      const myIdx = cards.indexOf(card);
      for (let i = myIdx - 1; i >= 0; i--) {
        if (cards[i].classList.contains('user')) {
          const userTurn = getTurnFromCard(cards[i]);
          if (userTurn) promptText = userTurn.assistantContext?.userText ?? userTurn.text;
          break;
        }
      }
    }
    if (!promptText) return;
    // 复用 terminal-input IPC，不新增 channel。
    // sid 必须取自这张卡片（getCardSessionId），不能用全局 activeSessionId ——
    // 否则在 A 会话的卡片上点重发，消息会打进当时恰好激活的 B 会话。
    const sid = getCardSessionId(card);
    if (action === 'retry-failed') { if (!sid || !sessions.has(sid)) return; }
    if (action === 'regen') {
      if (['commentary', 'activity'].includes(turn.phase)) return;
      const target = sessions.get(sid);
      const confirmed = await turnCardRenderer.confirmCardResend({
        text: promptText, sessionLabel: (target?.name || target?.title || target?.kind || '会话') + ' · ' + sid,
      });
      if (!confirmed) return;
      if (!sessions.has(sid)) { showPreviewNotice('目标会话已关闭，未重发。', 'error'); return; }
    }
    if (!sid || !sessions.has(sid)) { showPreviewNotice('目标会话已关闭，未重发。', 'error'); return; }
    const original = btn.textContent;
    let error = card.querySelector('.native-card-send-error');
    if (!error) { error = document.createElement('div'); error.className = 'native-card-send-error'; error.setAttribute('role', 'alert'); card.append(error); }
    error.textContent = ''; btn.disabled = true; btn.textContent = '提交中';
    if (!isNativeSession(sessions.get(sid))) armPtyBurstFallback(sid);
    ipcRenderer.invoke('session:send-prompt', { sessionId: sid, text: promptText, clientSubmissionId: require('node:crypto').randomUUID() })
      .then(result => {
        if (!result?.ok || result?.notSent) throw new Error(result?.message || '消息未能发送，请查看终端后重试');
        // 重发成功：收掉这张卡片上的「重发失败」红字，不挂到下次再点才消失（别的卡片的失败各自保留）。
        error.remove();
      })
      .catch(problem => { error.textContent = problem.message; if (!error.isConnected) card.append(error); })
      .finally(() => { btn.disabled = false; btn.textContent = original; });
    return;
  }

  if (action === 'edit-resend') {
    // Hub uses contenteditable div for input (not textarea):
    // - Single session: `<div class="floating-input-box" contenteditable>`
    // - Group chat: `<div id="mr-input-box" contenteditable>`
    // 输入框是按会话挂载的（mountFloatingInput 闭包绑定 sessionId），而这里用
    // document.querySelector 全局取第一个 —— 命中的很可能是另一个会话的框，
    // 文本填进去、用户一回车就发去了错误的 CLI。卡片不属于当前激活会话时直接
    // 拒绝，宁可少一次便利也不要串台（2026-07-28）。
    const cardSid = getCardSessionId(card);
    const groupMember = card.closest('[data-group-member]');
    const liveSid = groupMember ? groupMember.dataset.groupMember : card.closest('[data-split-secondary]') ? sessionSplit?.secondary()?.sessionId
      : (typeof activeSessionId !== 'undefined' && activeSessionId) || null;
    if (cardSid && liveSid && String(cardSid) !== String(liveSid)) {
      showToast('这条消息不属于当前会话', 'warning');
      return;
    }
    const inputEl = card.closest('.terminal-panel')?.querySelector('.floating-input-box')
      || document.getElementById('mr-input-box');
    if (inputEl) {
      const group = groupMember ? MeetingRoom.getMeetingData(MeetingRoom.getActiveMeetingId()) : null;
      const memberIndex = group?.subSessions.indexOf(cardSid);
      const mention = group ? '@' + (group.slotSpecs?.[memberIndex]?.memberId || 'm' + (memberIndex + 1)) + ' ' : '';
      await require('./card-edit-resend').editResend({ input: inputEl, sessionId: cardSid || liveSid,
        session: group ? null : sessions.get(cardSid || liveSid), text: mention + (turn.assistantContext?.userText ?? turn.text ?? ''),
        document, window, storage: localStorage, invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
        notify: showToast, readText: readContenteditablePlainText, replaceText: replaceContenteditableText,
        isCurrent: () => !cardSid || String(groupMember ? groupMember.dataset.groupMember : card.closest('[data-split-secondary]')
          ? sessionSplit?.secondary()?.sessionId : activeSessionId) === String(cardSid),
        saveDraft: saveFloatingInputDraft, historyChanged: () => {
          const bar = inputEl.closest('.floating-input-bar');
          if (bar?._editResendHistoryChanged) bar._editResendHistoryChanged();
          else bar?._codeagentInputHistoryChanged?.();
        } });
    }
    return;
  }
});

// === Spec 1 v0.9.0 · 视图切换 ===
// AI 会话默认卡片；后台仅由当前查看期间的显式操作打开。
let currentView = 'card'; // 'card' | 'pty'
let _cardViewBottomRestoreRaf = null;
const _cardOverlayFollowBottomBySession = new Map();

// Legacy view choices remain compatible with explicit tools; ordinary navigation
// always starts with cards, independently of the underlying CLI runtime.
const cardViewSessions = readCardViewSessions(localStorage);
// 按会话记住「后台显示方式」（2026-11-18 反馈）：只记用户亲手点的后台按钮和后台显示方式菜单。
const backstageLayoutMemory = require('../core/backstage-layout-memory.js');
const backstageLayoutBySession = backstageLayoutMemory.readBackstageLayouts(localStorage);
function rememberBackstageLayoutForSession(sessionId, layout) {
  if (backstageLayoutMemory.rememberBackstageLayout(backstageLayoutBySession, sessionId, layout)) {
    backstageLayoutMemory.writeBackstageLayouts(localStorage, backstageLayoutBySession);
  }
}
// 公司助理和各功能开的会话（会话栏「助理」页签里列的那些，2026-12-06）：从任何入口点进来都先是卡片视图。
// 用户这次切到后台只管这一次查看，不像普通会话那样记成下次的默认（「查看后台」跳转会记一笔，以前因此每次都进后台）。
function isFeatureSessionForView(session) {
  if (!session) return false;
  const teamIds = window.__teamUi?.memberIdSet?.(sessions, meetings);
  return require('./session-background-tasks').isFeatureSession(session, { isTeamMember: item => !!teamIds?.has?.(item.id) });
}
function rememberedBackstageLayout(sessionId) {
  return isFeatureSessionForView(sessions.get(sessionId)) ? 'card' : backstageLayoutMemory.backstageLayoutFor(backstageLayoutBySession, sessionId);
}
function selectionViewModeForSession(sessionId, session) {
  const cardCapable = !!session && session.kind !== 'powershell';
  // 上次停在后台、但真实终端已经收起的会话从卡片开始：不拿工作记录顶替终端，也不替用户重新打开。
  const terminalClosed = channelUi.statusFor(session).channel === 'structured';
  if (cardCapable && !terminalClosed && rememberedBackstageLayout(sessionId) === 'pty') return 'pty';
  return selectionViewModeFor(cardViewSessions, sessionId, { cardCapable });
}
// 切回一个上次停在「左右并排」的会话：等它的终端就绪后重新并排（最多等约 6 秒；期间用户切走或改了布局就不动）。
// 6 秒内没就绪（典型是休眠会话）：先显示卡片并轻提示一次，之后会话醒来、终端就绪时再恢复一次（m5 审查 2026-11-19）。
let _backstageRestoreTimer = null;
let _backstageRestorePending = null;
function restoreBackstageLayout(sessionId, attempt = 0) {
  clearTimeout(_backstageRestoreTimer); _backstageRestoreTimer = null;
  if (_backstageRestorePending && _backstageRestorePending !== sessionId) _backstageRestorePending = null;
  if (rememberedBackstageLayout(sessionId) !== 'split') { _backstageRestorePending = null; return; }
  if (!sessionSplit || activeSessionId !== sessionId || currentAppToolbarView() || sessionSplit.isBackstage() || sessionSplit.layout?.() === 'two') return;
  const session = sessions.get(sessionId);
  const ready = session && session.status !== 'dormant' && terminalCache.has(sessionId);
  if (!ready) {
    if (attempt < 20) _backstageRestoreTimer = setTimeout(() => restoreBackstageLayout(sessionId, attempt + 1), 300);
    else if (_backstageRestorePending !== sessionId) {
      _backstageRestorePending = sessionId;
      showToast(session && session.status === 'dormant'
        ? '这个会话在休眠，先显示卡片；唤醒后自动恢复左右并排'
        : '终端还没就绪，先显示卡片；就绪后自动恢复左右并排');
    }
    return;
  }
  _backstageRestorePending = null;
  sessionSplit.showBackstage()
    .then(() => syncBackstageButton())
    .catch(error => {
      if (attempt < 20 && activeSessionId === sessionId) _backstageRestoreTimer = setTimeout(() => restoreBackstageLayout(sessionId, attempt + 1), 300);
      else console.warn('[backstage] restore split failed:', error && error.message);
    });
}
// 等过头的那个会话后来醒了 / 状态变了：再试一次恢复左右并排（仍只在它是当前会话时）。
// 休眠会话唤醒时走 session-created（换成活会话），其余状态变化走 session-updated，两条都接。
for (const channel of ['session-created', 'session-updated']) {
  ipcRenderer.on(channel, (_e, payload) => {
    const id = payload && payload.session && payload.session.id;
    if (!id || id !== _backstageRestorePending) return;
    setTimeout(() => { if (_backstageRestorePending === id && activeSessionId === id) restoreBackstageLayout(id); }, 0);
  });
}
function rememberViewModeForSession(sessionId, mode) {
  if (rememberViewMode(cardViewSessions, sessionId, mode)) writeCardViewSessions(localStorage, cardViewSessions);
}
function forgetViewModeForSession(sessionId) {
  // 这里原来还清一个从未定义过的 memberCardDefaults，每次关会话都抛 ReferenceError，session-closed 后半段
  //   （释放终端、主区回主页、重绘侧栏）全部没执行；已删掉那两行。
  _cardOverlayFollowBottomBySession.delete(sessionId);
  if (forgetViewMode(cardViewSessions, sessionId)) writeCardViewSessions(localStorage, cardViewSessions);
  rememberBackstageLayoutForSession(sessionId, 'card');
}
let _terminalRuntimeStatusTicker = null;
const { createCardQuestionNavigator } = require('./card-question-navigator.js');
const questionHistoryIndex = require('./question-history-index.js').createQuestionHistoryIndex({
  activeCardSession: () => (activeMeetingId || currentView !== 'card' || !activeSessionId) ? null : sessions.get(activeSessionId) || null,
  pager: cardHistoryPager,
  container: () => document.getElementById('msg-overlay'),
  invoke: (channel, args) => ipcRenderer.invoke(channel, args),
  onChange: () => {
    cardQuestionNavigator.refresh();
    window.__hubCardViewStyle?.refresh?.();
  },
});
const cardQuestionNavigator = createCardQuestionNavigator({
  document,
  window,
  overlay: document.getElementById('msg-overlay'),
  root: document.getElementById('card-question-nav'),
  getCurrentView: () => currentView,
  getActiveSessionId: () => activeSessionId,
  getTurnById: (turnId) => window._sessionTurns && window._sessionTurns.get(turnId),
  requestAnimationFrame: callback => requestAnimationFrame(callback),
  cancelAnimationFrame: handle => cancelAnimationFrame(handle),
  // 长对话分页只挂最近几页时：早期提问从整段索引列出，点到再分页加载定位。
  getUnloadedQuestions: () => questionHistoryIndex.unloaded(),
  revealQuestion: question => questionHistoryIndex.reveal(question),
});
cardQuestionNavigator.init();

// === Spec 3 · W15+W16: streaming indicator ===
// RuntimeTruth 的 starting/running 同时驱动 header、侧栏与卡片内提示；原始 PTY
// 字节突发只是最低置信度兜底，不能再单独定义“agent 还在干活”。
//
// W16 改进：
// (1) 防 flash 延迟移除：assistant 一轮完成（end_turn）→ 短暂 silence → status=idle，
//     接着可能又有下一轮 → status=running。中间 gap 让 indicator 闪烁，不友好。
//     status idle 时延迟 1.5s 才移除（gap < 1.5s 时 indicator 视觉上保持显示）。
// (2) 文案动态：0 卡时显示"Claude 正在思考…"（首响应等待）；
//     ≥1 卡时显示"Claude 还在生成更多回复…"（暗示后续还有，user 关心的核心）。
const _W16_DELAYED_REMOVE_MS = 1500;
const _w16RemoveTimers = new Map(); // sessionId → setTimeout id
const _codexSubmitPendingTimers = new Map(); // sessionId -> setTimeout id
const _kimiBackgroundFinishTimers = new Map(); // sessionId -> setTimeout id
const _CODEX_CARD_SUBMIT_PENDING_MS = 15 * 1000;
const _CODEX_CARD_WORK_MAX_MS = 45 * 60 * 1000;
const _KIMI_BACKGROUND_FINISH_GRACE_MS = 30 * 1000;

function markCodexCardWorking(sessionId, source = 'prompt', runtimeOptions = {}) {
  const session = sessions.get(sessionId);
  if (isNativeAgent(session)) return;
  if (!session || !isTranscriptCliKind(session.kind) || session.status === 'dormant') return;
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  if (source === 'floating_input') {
    applyPromptSubmitted(session, { submittedAt: Date.now() });
  } else {
    clearSessionAttention(session);
  }
  const observedAt = Number(runtimeOptions.observedAt) || Date.now();
  const confirmedRunning = source === 'task_started'
    || source === 'rollout_task_started'
    || source === 'kimi_background_agent';
  const runtimeState = confirmedRunning ? RUNTIME_RUNNING : RUNTIME_STARTING;
  const confidence = source === 'task_started' || source === 'rollout_task_started'
    ? CONFIDENCE_AUTHORITATIVE
    : CONFIDENCE_SEMANTIC;
  session.cardWorkingSince = observedAt;
  if (!session.runStartedAt) session.runStartedAt = session.cardWorkingSince;
  session.cardWorkingSource = source;
  session._agentWorking = 'card';
  session._runSource = 'semantic';
  session._lastOutputTs = observedAt;
  const provider = isKimiCliKind(session.kind)
    ? 'kimi'
    : String(session.kind || '').replace(/-resume$/i, '').toLowerCase() === 'gemini'
      ? 'gemini'
      : 'codex';
  observeSessionRuntime(session, {
    state: runtimeState,
    source: `${provider}-${source}`,
    confidence,
    observedAt,
    startedAt: Number(runtimeOptions.startedAt) || session.runStartedAt || observedAt,
    turnId: runtimeOptions.turnId || null,
    evidence: runtimeOptions.evidence || null,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  if (source === 'floating_input') {
    const timer = setTimeout(() => {
      _codexSubmitPendingTimers.delete(sessionId);
      const latest = sessions.get(sessionId);
      if (!latest || latest.cardWorkingSource !== 'floating_input') return;
      latest.cardWorkingSince = null;
      latest.cardWorkingSource = null;
      latest._agentWorking = null;
      latest._runSource = null;
      latest.runStartedAt = null;
      observeSessionRuntime(latest, {
        state: RUNTIME_UNKNOWN,
        source: 'codex-submit-timeout',
        confidence: CONFIDENCE_INFERRED,
        observedAt: Date.now(),
        reason: 'no-task-started-or-pty-running-evidence',
      });
      disarmPtyBurstFallback(latest);
      if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
      scheduleSessionListRender();
    }, _CODEX_CARD_SUBMIT_PENDING_MS);
    _codexSubmitPendingTimers.set(sessionId, timer);
  }
}

function clearCodexCardWorking(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  session.cardWorkingSince = null;
  session.cardWorkingSource = null;
  session._agentWorking = null;
  session._runSource = null;
  disarmPtyBurstFallback(session);
}

function hasKimiBackgroundWork(session) {
  return !!(
    session
    && session._kimiBackgroundJobs instanceof Set
    && session._kimiBackgroundJobs.size > 0
  );
}

function clearKimiBackgroundFinishTimer(sessionId) {
  const timer = _kimiBackgroundFinishTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  _kimiBackgroundFinishTimers.delete(sessionId);
}

function onKimiBackgroundWorkEvent(payload) {
  const { hubSessionId, phase, jobId } = payload || {};
  if (!hubSessionId || !jobId) return;
  const session = sessions.get(hubSessionId);
  if (!session || !isKimiCliKind(session.kind) || session.status === 'dormant') return;
  if (!(session._kimiBackgroundJobs instanceof Set)) session._kimiBackgroundJobs = new Set();

  if (phase === 'started') {
    clearKimiBackgroundFinishTimer(hubSessionId);
    session._kimiBackgroundJobs.add(String(jobId));
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', { observedAt: Date.now() });
    scheduleSessionListRender();
    schedulePersist();
    return;
  }

  if (phase !== 'finished') return;
  session._kimiBackgroundJobs.delete(String(jobId));
  if (hasKimiBackgroundWork(session)) {
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', { observedAt: Date.now() });
    scheduleSessionListRender();
    return;
  }

  // tool.result is normally followed by Kimi's final step.end, which clears the
  // working state through the existing turn-complete path. If that record is
  // missing, stop showing a stale green light after a short grace period.
  clearKimiBackgroundFinishTimer(hubSessionId);
  const timer = setTimeout(() => {
    _kimiBackgroundFinishTimers.delete(hubSessionId);
    const latest = sessions.get(hubSessionId);
    if (!latest || hasKimiBackgroundWork(latest)) return;
    if (latest.cardWorkingSource !== 'kimi_background_agent') return;
    clearCodexCardWorking(hubSessionId);
    observeSessionRuntime(latest, {
      state: RUNTIME_UNKNOWN,
      source: 'kimi-background-finished-no-turn-complete',
      confidence: CONFIDENCE_INFERRED,
      observedAt: Date.now(),
      reason: 'background-finished-without-authoritative-turn-complete',
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    scheduleSessionListRender();
    schedulePersist();
  }, _KIMI_BACKGROUND_FINISH_GRACE_MS);
  _kimiBackgroundFinishTimers.set(hubSessionId, timer);
}

function hasSemanticCardWorking(session) {
  if (!session) return false;
  if (!isTranscriptCliKind(session.kind) || sessionNeedsUserInput(session) || !session.cardWorkingSince) return false;
  const maxAge = session.cardWorkingSource === 'floating_input'
    ? _CODEX_CARD_SUBMIT_PENDING_MS
    : _CODEX_CARD_WORK_MAX_MS;
  if (Date.now() - session.cardWorkingSince > maxAge) {
    session.cardWorkingSince = null;
    session.cardWorkingSource = null;
    return false;
  }
  return true;
}

function isSessionCardWorking(session) {
  if (!session) return false;
  return sessionRuntimeIsActive(session);
}

function cardWorkingLabel(session) {
  if (!session) return 'AI';
  const base = isCodexKind(session.kind) ? 'Codex' : isKimiCliKind(session.kind) ? 'Kimi' : (session.kind || 'AI');
  return base.charAt(0).toUpperCase() + base.slice(1).replace(/-resume$/i, '');
}

function _updateStreamingIndicator(sessionId) {
  if (sessionId !== activeSessionId) return;
  const overlay = document.getElementById('msg-overlay');
  if (!overlay) return;
  const sess = sessions.get(sessionId);
  const trustedRepo = require('./codeagent-trusted-repo');
  trustedRepo.renderNotice(document, overlay, sess, () => trustedRepo.openSession(window));
  syncFallbackNotice();
  // CodeAgent 首次准备还没做完（等用户点信任框可能超过「启动中」的 15 秒有效期）时，指示条照样留着并每秒刷新。
  const isRunning = !trustedRepo.isBlocked(sess) && (isSessionCardWorking(sess) || !!(sess && sess.codeagentLaunchPhase && sess.codeagentLaunchPhase.label));
  // 多方审查 P1 (DeepSeek + Claude 共识)：querySelector 不带 dataset 过滤会拿到
  // 别 session 残留的 indicator（1.5s 延迟移除期间），快速切 session 时新 session
  // 会"接管"旧 indicator 导致显示错乱或 timer 触发时误删新 session 的 indicator。
  // 加 [data-session-id] 过滤强 session 隔离。
  const sidStr = String(sessionId);
  let indicator = overlay.querySelector(`.streaming-indicator[data-session-id="${CSS.escape(sidStr)}"]`);
  // 任何状态变化先取消 pending 延迟移除（如 idle→running 在 gap 期间，要立刻取消移除）
  if (_w16RemoveTimers.has(sessionId)) {
    clearTimeout(_w16RemoveTimers.get(sessionId));
    _w16RemoveTimers.delete(sessionId);
  }
  if (isRunning && currentView === 'card') {
    // Own the status at the stream tail. Activity cards may be hidden and
    // progress headers may be folded; neither can own live runtime feedback.
    const targetParent = overlay;

    if (!indicator) {
      // 2026-05-06 maintainer scroll-respect-user:append 前记录是否在底部,仅满足条件才滚
      //   (status running↔idle 反复切换时频繁触发的强制 scroll 是历史 bug 主因之一)
      const wasAtBottom = _isCardOverlayAtBottom(overlay);
      indicator = document.createElement('span');
      indicator.className = 'streaming-indicator hw-sweep';
      indicator.dataset.sessionId = String(sessionId);
      indicator.innerHTML = '<span class="spinner-icon" aria-hidden="true"></span>';
      targetParent.appendChild(indicator);
      if (wasAtBottom && targetParent === overlay) cardFollowScroll.request();
    } else if (indicator.parentElement !== targetParent || overlay.lastElementChild !== indicator) {
      targetParent.appendChild(indicator);
    }
    // 卡片内常驻短文案；完整上下文仍放 title，header 胶囊显示精确持续时长。
    const cardCount = overlay.querySelectorAll('.turn-card[data-turn-id]').length;
    const label = cardWorkingLabel(sess);
    const pendingSubmit = sess && sess.cardWorkingSource === 'floating_input';
    const runtimeTruth = getSessionRuntimeTruth(sess);
    const starting = runtimeTruth.state === RUNTIME_STARTING;
    indicator.title = pendingSubmit || starting
      ? `${label} 正在接收输入…`
      : (cardCount === 0 ? `${label} 正在工作…` : `${label} 仍在工作，可能还会更新卡片`);
    indicator.setAttribute('aria-label', indicator.title);
    indicator.dataset.label = cardCount === 0
      ? (pendingSubmit || starting ? `${label} 启动中` : `${label} 工作中`)
      : (pendingSubmit || starting ? '启动中' : '工作中');
    // 结构化会话：卡片 15 秒没有新内容时在「工作中」下面补一行（正在做什么、做了多久、是否可能卡住）。
    if (sess && sess.channelPrimary === 'structured') paintSilenceLine(sess, indicator, overlay, label);
    else removeSilenceLine(overlay, sidStr);
    // 首次准备（2026-11-07）：CodeAgent 在后台确认目录信任、选模型时，把走到哪一步、已等多久写在这条指示上。
    const launchPhase = sess && sess.codeagentLaunchPhase;
    if (launchPhase && launchPhase.label) {
      indicator.dataset.launchPhase = '1';
      indicator.dataset.label = require('./wait-progress').waitText({ label: launchPhase.label, from: sess.cardWorkingSince || launchPhase.since, hint: launchPhase.hint });
      indicator.title = launchPhase.label;
    } else delete indicator.dataset.launchPhase;
    const phaseActions = require('./launch-phase-actions');
    phaseActions.syncLaunchPhaseActions(document, indicator, phaseActions.wantedActions(launchPhase), {
      'send-now': async () => {
        const result = await ipcRenderer.invoke('codeagent-launch:send-now', { sessionId });
        if (!result?.ok) throw new Error('这一步已经结束，消息正在发出');
      },
      'open-backstage': async () => { await selectSession(sessionId, { splitBypass: true }); await openMainBackstage(sessionId); },
      onError: error => showToast(error.message || String(error), 'info'),
    });
  } else if (!isRunning && indicator) {
    removeSilenceLine(overlay, sidStr);
    const runtimeTruth = getSessionRuntimeTruth(sess);
    if (isNativeAgent(sess) || [RUNTIME_WAITING, RUNTIME_COMPLETED, RUNTIME_FAILED, RUNTIME_DORMANT].includes(runtimeTruth.state)) {
      indicator.remove();
      return;
    }
    // 延迟 1.5s 移除（防 silence gap 闪烁）
    const timer = setTimeout(() => {
      _w16RemoveTimers.delete(sessionId);
      const ov = document.getElementById('msg-overlay');
      if (!ov) return;
      // 多方审查 P1：同样按 data-session-id 过滤，只 remove 自己 session 的 indicator
      const cur = ov.querySelector(`.streaming-indicator[data-session-id="${CSS.escape(sidStr)}"]`);
      if (!cur) return;
      // 二次确认：1.5s 后状态仍非 running 才真正移除
      const sess2 = sessions.get(sessionId);
      if (sessionId !== activeSessionId || !sess2 || sess2.status !== 'running' || currentView !== 'card') {
        cur.remove();
      }
    }, _W16_DELAYED_REMOVE_MS);
    _w16RemoveTimers.set(sessionId, timer);
  } else if (currentView !== 'card' && indicator) {
    // 不在卡片视图 → 立即移除（不延迟，因为根本看不见）
    indicator.remove();
  }
  if (!isRunning || currentView !== 'card') removeSilenceLine(overlay, sidStr);
  // 回合结束：清掉这个会话的「最近可见内容」时间，下一轮从头算。
  if (!isRunning) _silenceVisible.delete(sessionId);
}

// === 结构化会话的静默兜底行（renderer/live-silence-line.js）===
// 回合在跑、卡片 15 秒没有新可见内容时写正在做什么；「可能卡住」与输入框状态行同源：
// 工具在跑但 30 分钟没有任何输出也提示可能卡住。给「看后台」「停止」。
const _silenceVisible = new Map();
ipcRenderer.on('session-system-resumed', (_event, { at }) => {
  require('../core/session-warning').noteResume(at);
  _silenceVisible.clear();
  if (activeSessionId) _updateStreamingIndicator(activeSessionId);
});
function markStructuredStreamEvent(sessionId) {
  const session = sessions.get(sessionId);
  if (session?.channelPrimary === 'structured') session.lastOutputAt = Date.now();
}
function removeSilenceLine(overlay, sidStr) {
  overlay?.querySelector(`.live-silence-line[data-session-id="${CSS.escape(sidStr)}"]`)?.remove();
}
function paintSilenceLine(sess, indicator, overlay, label) {
  const { silenceLine, visibleSignature } = require('./live-silence-line');
  const now = Date.now();
  const turns = window._sessionTurns ? [...window._sessionTurns.values()] : [];
  const sig = visibleSignature(turns);
  const startedAt = Number(sess.nativeRuntime?.startedAt) || Number(sess.cardWorkingSince) || 0;
  let seen = _silenceVisible.get(sess.id);
  // 换了一轮（开始时间变了）或卡片有了新内容，都从头算。
  if (!seen || seen.sig !== sig || seen.turn !== startedAt) { seen = { sig, at: now, turn: startedAt }; _silenceVisible.set(sess.id, seen); }
  const channelStatus = require('./channel-status');
  if (!channelStatus.canCheckSilence(sess)) { removeSilenceLine(overlay, sess.id); return; }
  const ch = channelUi.statusFor(sess, { now, runtime: deriveSessionRuntimeStatus(sess, { isRunning: true }) });
  const model = silenceLine({ now, startedAt, lastVisibleAt: seen.at,
    lastEventAt: Math.max(channelStatus.lastOutputAt(sess, channelUi.store.get(sess.id)), seen.at), turns, label,
    ...(ch && ch.channel ? { stale: !!ch.stale } : {}) });
  let line = overlay.querySelector(`.live-silence-line[data-session-id="${CSS.escape(String(sess.id))}"]`);
  const activityAt = Math.max(channelStatus.lastOutputAt(sess, channelUi.store.get(sess.id)), seen.at);
  if (!model || (seen.dismissedAt === activityAt && (!model.stuck || seen.dismissedStuck)) ||
      (model.stuck && channelUi.hasWarning(sess.id))) { line?.remove(); return; }
  if (!line) {
    line = document.createElement('div');
    line.className = 'live-silence-line';
    line.dataset.sessionId = String(sess.id);
    line.setAttribute('role', 'status');
    line.innerHTML = '<span class="live-silence-text"></span><span class="live-silence-acts">'
      + '<button type="button" class="live-silence-btn" data-silence-act="backstage" title="看后台的原始输出">看后台</button>'
      + '<button type="button" class="live-silence-btn" data-silence-act="stop" title="中断当前这一轮">停止</button>'
      + '<button type="button" class="live-silence-btn" data-silence-act="close" aria-label="收起这条（不会停止任务）" title="收起这条（不会停止任务）">×</button></span>';
    // 按这一行所属的会话操作，分屏时不会停错会话。
    const owner = String(sess.id);
    line.addEventListener('click', event => {
      const act = event.target?.closest?.('[data-silence-act]')?.dataset.silenceAct;
      if (act === 'close') {
        const current = _silenceVisible.get(sess.id);
        if (current) {
          current.dismissedAt = Number(line.dataset.activityAt);
          current.dismissedStuck = line.dataset.stuck === '1';
        }
        line.remove();
        return;
      }
      if (act === 'backstage') { if (activeSessionId === owner) document.getElementById('btn-backstage')?.click(); }
      // 与输入框旁 ■ 同一个按钮：三家各自的中断走法都在它里面。
      else if (act === 'stop') document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(owner)}"] .floating-input-stop`)?.click();
    });
  }
  if (line.previousElementSibling !== indicator) indicator.after(line);
  line.dataset.stuck = model.stuck ? '1' : '';
  line.dataset.activityAt = String(activityAt);
  const text = line.querySelector('.live-silence-text');
  if (text.textContent !== model.text) text.textContent = model.text;
}
// 卡片静止时也要走时：每 5 秒刷一次当前结构化会话的「工作中」与兜底行。
require('./visible-interval.js').visibleInterval(() => {
  if (document.hidden || !activeSessionId || currentView !== 'card') return;
  const s = sessions.get(activeSessionId);
  if (s && s.channelPrimary === 'structured' && isSessionCardWorking(s)) _updateStreamingIndicator(activeSessionId);
}, 5000, { label: 'card-clock' });

// remember=false 用于「按会话恢复视图」这种回放场景：那不是用户在表达偏好，
// 不该反过来覆盖记忆。用户点切换按钮走默认的 remember=true。
function applyViewMode(mode, { remember = true, skipPreviousCardCapture = false } = {}) {
  if (mode !== 'card') for (const bar of document.querySelectorAll('.floating-input-bar')) { bar._codeagentSkills?.close(); bar._slashPicker?.close(); bar.querySelector('.floating-input-box')?._matePicker?.close(); }
  sessionSplit?.leaveBackstage();
  // A native Claude session has a read-only backstage like Codex: engine output
  // is delivered to its terminal, input still goes through the composer
  // (terminal.onData ignores it). Forcing card view here made the 后台 button
  // do nothing.
  const previousView = currentView;
  const overlay = document.getElementById('msg-overlay');
  if (mode !== 'card' && _cardViewBottomRestoreRaf) {
    cancelAnimationFrame(_cardViewBottomRestoreRaf);
    _cardViewBottomRestoreRaf = null;
  }
  if (overlay && activeSessionId && !skipPreviousCardCapture
      && previousView === 'card' && mode !== 'card') {
    _cardOverlayFollowBottomBySession.set(activeSessionId, _isCardOverlayAtBottom(overlay));
  }
  currentView = mode;
  terminalCache.get(activeSessionId)?._codexBackstage?.setVisible(mode === 'pty');
  if (remember) rememberViewModeForSession(activeSessionId, mode);
  if (terminalPanelEl) terminalPanelEl.classList.toggle('card-view-active', mode === 'card');
  if (overlay) overlay.classList.toggle('hidden', mode !== 'card');
  // Selection mounts a new history view next. Measuring the outgoing cards
  // under the new session identity forces an unnecessary synchronous layout.
  if (!skipPreviousCardCapture) cardQuestionNavigator.refresh();
  cardMultiSelectController.setVisible(mode === 'card' && !!activeSessionId);
  syncBackstageButton(skipPreviousCardCapture ? !!activeSessionId : undefined);
  // 切到 PTY 时 refit xterm
  if (mode === 'pty' && typeof terminalCache !== 'undefined') {
    const cached = terminalCache.get(activeSessionId);
    if (cached && cached.fitAddon) {
      setCardHiddenTerminal(cached, false);
      setBehindCardsPaused(cached.terminal, false, { refresh: false });
      loadGpuRenderer(cached);
      scheduleVisibleTerminalRecovery(activeSessionId, cached, { pinBottom: false });
    }
  }
  if (mode === 'card' && BACKSTAGE_KEEPS_TERMINAL && typeof terminalCache !== 'undefined') {
    setBehindCardsPaused(terminalCache.get(activeSessionId)?.terminal, true);
  }
  if (mode === 'card' && !BACKSTAGE_KEEPS_TERMINAL && typeof terminalCache !== 'undefined') {
    unloadGpuRenderer(terminalCache.get(activeSessionId));
    setCardHiddenTerminal(terminalCache.get(activeSessionId), true);
  }
  // Spec 3 · W3 resume bug fix (b)：切到卡片时若历史从未全量加载过，
  // 主动 trigger load — 用 _cardHistoryHydratedSid 状态标记而非 DOM 检测，
  // 因为 turn-complete-event 可能已在 overlay 留了单张卡但历史并未 hydrate。
  if (mode === 'card' && overlay && typeof loadSessionHistoryToOverlay === 'function' && activeSessionId && !skipPreviousCardCapture) {
    if (previousView !== 'card') for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === activeSessionId) void bar._codeagentSkills?.refresh();
    }
    if (_cardHistoryHydratedSid !== activeSessionId || previousView !== 'card') {
      // PTY output does not update the hidden card DOM. Refresh on return,
      // preserving existing cards and the user's scroll intent.
      (sharedChannelSwapReload(activeSessionId)
        || loadSessionHistoryToOverlay(activeSessionId, { incremental: _cardHistoryHydratedSid === activeSessionId })).then(r => {
        if (r && r.mounted > 0) _cardHistoryHydratedSid = activeSessionId;
      }).catch(err => {
        console.warn('[applyViewMode card] auto-load failed:', err);
      });
    }
  }
  // Spec 3 · W15：切到 card 立即 sync streaming indicator（active session 可能正在 running）；
  // 切到 PTY 立即移除（_updateStreamingIndicator 内部 currentView !== 'card' 分支处理）。
  if (activeSessionId && typeof _updateStreamingIndicator === 'function') {
    _updateStreamingIndicator(activeSessionId);
  }
  if (!skipPreviousCardCapture) updateFloatingBarState();
  if (overlay && mode === 'card' && previousView !== 'card'
      && _cardOverlayFollowBottomBySession.get(activeSessionId) === true) {
    // updateFloatingBarState re-enables the 31px card footer. That shrinks the
    // message viewport after the old scrollTop was restored and otherwise
    // leaves the newest question partially behind the footer. Preserve user
    // intent: only re-pin when they were already following the bottom before
    // leaving card view; a reader who scrolled up stays exactly where they were.
    const pinBottom = () => cardFollowScroll.request();
    const restoreSessionId = activeSessionId;
    pinBottom();
    if (_cardViewBottomRestoreRaf) cancelAnimationFrame(_cardViewBottomRestoreRaf);
    _cardViewBottomRestoreRaf = requestAnimationFrame(() => {
      _cardViewBottomRestoreRaf = null;
      if (currentView === 'card' && activeSessionId === restoreSessionId) pinBottom();
    });
  }
}

function clearRuntimeTruthExpiryTimer(sessionId) {
  const timer = _runtimeTruthExpiryTimers.get(sessionId);
  if (!timer) return;
  clearTimeout(timer);
  _runtimeTruthExpiryTimers.delete(sessionId);
}

function observeSessionRuntime(sessionOrId, observation, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session) return { applied: false, reason: 'missing-session' };
  const result = applySessionRuntimeObservation(session, observation, options);
  if (!result.applied) return result;
  // 输入框就绪、键入回显和字节突发都可能先于真正的回答。
  const source = String(observation?.source || '');
  if (result.truth?.state === observation?.state && (
    (observation?.state === RUNTIME_RUNNING && source !== 'pty-byte-burst' && !source.endsWith('-pty-output-after-submit')) ||
    (observation?.state === RUNTIME_COMPLETED && !source.startsWith('pty-')))) {
    composerWaits.progress(session.id, Number(observation.completedAt || observation.observedAt));
  }
  clearRuntimeTruthExpiryTimer(session.id);
  if (!result.truth || !result.truth.expiresAt) return result;
  const sequence = result.truth.sequence;
  const delay = Math.max(0, result.truth.expiresAt - Date.now() + 5);
  const timer = setTimeout(() => {
    _runtimeTruthExpiryTimers.delete(session.id);
    const latest = sessions.get(session.id);
    if (!latest || latest !== session || !latest.runtimeTruth || latest.runtimeTruth.sequence !== sequence) return;
    if (Date.now() < Number(latest.runtimeTruth.expiresAt || 0)) return;
    const expiredSource = latest.runtimeTruth.source || 'runtime-observation';
    latest._agentWorking = null;
    latest._runSource = null;
    latest.cardWorkingSince = null;
    latest.cardWorkingSource = null;
    latest.runStartedAt = null;
    applySessionRuntimeObservation(latest, {
      state: RUNTIME_UNKNOWN,
      source: `expired:${expiredSource}`,
      confidence: CONFIDENCE_NONE,
      observedAt: Date.now(),
      reason: 'observation-expired',
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(latest.id);
    scheduleSessionListRender();
  }, delay);
  _runtimeTruthExpiryTimers.set(session.id, timer);
  return result;
}

function recoverVisibleActiveTerminalSurface() {
  // Chromium can evict an xterm Canvas/WebGL surface while the Hub window is
  // hidden without changing the terminal's geometry. ResizeObserver therefore
  // has nothing to report when the window returns, even though the logical
  // buffer is still complete. Repaint only the visible PTY; do not move the
  // user's scroll position.
  if ((currentView !== 'pty' && !sessionSplit?.isBackstage()) || activeMeetingId || !activeSessionId) return false;
  const cached = terminalCache.get(activeSessionId);
  if (!cached || !cached.fitAddon) return false;
  scheduleVisibleTerminalRecovery(activeSessionId, cached, { pinBottom: false });
  return true;
}

function sessionStageCovered() {
  const stage = document.getElementById('terminal-panel');
  if (!stage) return false;
  const r = stage.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
  return !!hit && !stage.contains(hit) && !!hit.closest('[class*="-page"]');
}
// 捕获阶段：「后台」2026-12-06 起在输入框下方工具行里，输入框条在冒泡阶段拦下了点击（stopPropagation），冒泡监听收不到。
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('#btn-backstage');
  if (btn && !btn.hidden && sessionSplit?.isBackstage()) {
    sessionSplit.leaveBackstage(); syncBackstageButton(); rememberBackstageLayoutForSession(activeSessionId, 'card'); return;
  }
  if (btn && !btn.hidden && sessionSplit?.isSecondaryFocused()) {
    const sec = sessionSplit.secondary();
    if (sec?.mode() === 'pty') closeSecondaryBackstage(sec);
    else void openSecondaryBackstage(sec);
    return;
  }
  if (btn && !btn.hidden && activeSessionId && !currentAppToolbarView()) {
    // 会话区被公司助理、会议、论坛、个人页这类整页视图盖着时，点「后台」以前只在背后切了视图、看着没反应（2026-11-20 按钮探针）：
    // 先把会话切回前台，用户马上看到切换结果。
    if (sessionStageCovered()) {
      const id = activeSessionId;
      // 各整页视图都在 window 上登记了 __xxxHide（互相切换时用的就是它们）；会话自身不一定关得掉公司页，这里全部关掉。
      for (const key of Object.keys(window)) { if (/^__\w+Hide$/.test(key) && typeof window[key] === 'function') { try { window[key](); } catch { /* 页面已关 */ } } }
      void Promise.resolve(selectSession(id)).then(() => { if (activeSessionId === id && currentView !== 'pty') void openMainBackstage(id); else syncBackstageButton(); }).catch(() => {});
      return;
    }
    if (currentView === 'pty') {
      applyViewMode('card');
      rememberBackstageLayoutForSession(activeSessionId, 'card');
    } else {
      void openMainBackstage(activeSessionId);
    }
  } else if (btn) {
    noteBackstageOpen(activeSessionId, { ignored: btn.hidden ? 'button-hidden' : !activeSessionId ? 'no-session' : `page:${currentAppToolbarView()}` });
  }
}, true);
// 点「后台」的回执（2026-10-19 用户公司真机 v2.1.15：后台打不开，隔离实例复现不出）：写进窗口事件日志
// （<数据目录>/logs/window-events.log，远程直查能读到），1.5 秒后记终端层是不是真的在屏幕上、有没有内容。
// 只在用户点「后台」时记，不含终端里的文字。
function noteBackstageOpen(sessionId, { ignored = '' } = {}) {
  const send = detail => { try { ipcRenderer.send('hub:page-window-event', { event: 'backstage', view: currentView, sessions: sessions.size, ...detail }); } catch {} };
  const s = sessionId ? sessions.get(sessionId) : null;
  const base = { session: String(sessionId || '').slice(0, 8), kind: s ? s.kind : null, pool: s && s.codeagentPoolAccount ? 'pool' : s ? 'personal' : null, dpr: window.devicePixelRatio };
  if (ignored) { send({ ...base, ignored }); return; }
  setTimeout(() => {
    try {
      const t = terminalCache.get(sessionId);
      const el = t && t.container;
      const r = el ? el.getBoundingClientRect() : null;
      const hit = r && r.width ? document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) : null;
      let lines = 0;
      try { const b = t.terminal.buffer.active; for (let i = 0; i < b.length; i += 1) if (b.getLine(i)?.translateToString(true).trim()) lines += 1; } catch {}
      send({ ...base, active: activeSessionId === sessionId, nowView: currentView, cached: !!t, display: el ? getComputedStyle(el).display : null,
        size: r ? `${Math.round(r.width)}x${Math.round(r.height)}` : null, hitTerminal: !!(hit && el && el.contains(hit)), hitWhat: hit && !(el && el.contains(hit)) ? String(hit.id || hit.className || hit.tagName).slice(0, 60) : null,
        grid: t && t.terminal ? `${t.terminal.cols}x${t.terminal.rows}` : null, lines, renderer: t ? (t._rendererMode || null) : null, hydrated: t ? !!t._hydrated : null });
    } catch (error) { send({ ...base, error: String(error && error.message || error).slice(0, 120) }); }
  }, 1500);
}

// T10 placeholder: "切到 PTY 视图" link
document.addEventListener('click', (e) => {
  const starter = e.target.closest && e.target.closest('[data-welcome-prompt]');
  if (starter) {
    const box = starter.closest('.terminal-panel')?.querySelector('.floating-input-box');
    if (box) {
      if (!box.textContent.trim() && !box.querySelector('img, [data-file-path]')) {
        box.textContent = starter.dataset.welcomePrompt;
        box.dispatchEvent(new Event('input', { bubbles: true }));
      }
      box.focus();
      const range = document.createRange();
      range.selectNodeContents(box); range.collapse(false);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    }
    return;
  }
  const a = e.target.closest && e.target.closest('[data-action="switch-to-pty"]');
  if (!a) return;
  e.preventDefault();
  void openMainBackstage(activeSessionId);
});

// 卡片层要按 header / 输入栏的**实测**高度让位，不能写死常量。
// 详见 styles/card-view.css 里 .msg-overlay 的注释。
// 输入栏自己的子元素，加上挂在内容栈里、绝对定位浮在输入栏上方的提示带（Claude 操作区、终端「等你操作」）：
// 都算进输入栏占位，对话区和右侧问题目录才会让开，不被提示带盖住最后几行（2026-12-07）。
function floatingBarChromeParts(bar) {
  return [...bar.children, ...bar.querySelectorAll(':scope > .fi-content-stack > .codex-native-controls')];
}

function measureFloatingBarVisualHeight(bar) {
  if (!bar) return 0;
  const barRect = bar.getBoundingClientRect();
  let top = barRect.top;
  let bottom = barRect.bottom;
  for (const child of floatingBarChromeParts(bar)) {
    // 唤醒进度已写进输入框状态行（2026-12-07 起不再另浮唤醒条），这里不再有要跳过的浮层；重发条照旧计入。
    const style = getComputedStyle(child);
    if (style.display === 'none') continue;
    // 收起后悬浮在终端右下角的「展开输入框」（#2795）不占栏位，卡片层 / 跳到最新不为它让位。
    if (child.classList?.contains('composer-expand') && style.position === 'absolute') continue;
    const rect = child.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    top = Math.min(top, rect.top);
    bottom = Math.max(bottom, rect.bottom);
  }
  return Math.ceil(Math.max(0, bottom - top));
}

// The terminal wait strip can stay visible until a late receipt arrives.
const { beginPromptDelivery, applyPromptReceipt } = require('./prompt-delivery-state.js');
const floatingPromptDeliveries = new Map();

// 发送失败待重发的那条，按会话记住（renderer/composer-resend-strip.js）；输入框重建后照样挂出提示条。
const composerResendPending = new Map();
const composerWaits = require('./composer-resend-strip').createSendWaits(sessionId => {
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId !== sessionId) continue;
    try { bar._resendStrip?.refresh(); }
    catch (error) { console.warn('[composer] 刷新发送提示失败', error.message); }
  }
});

function updateFloatingPromptReceipt(receipt) {
  if (!receipt?.sessionId) return;
  if (['confirmed', 'delivered', 'content-mismatch', 'stopped', 'failed'].includes(receipt.status)) {
    composerWaits.finish(receipt.sessionId, receipt.clientSubmissionId, receipt.status);
  }
  if (receipt.status === 'confirmed' && receipt.clientSubmissionId) {
    require('./composer-resend-strip').forgetConfirmed(composerResendPending, receipt.sessionId, receipt.clientSubmissionId);
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === receipt.sessionId) bar._resendStrip?.clearIfSubmission(receipt.clientSubmissionId);
    }
  }
  const state = floatingPromptDeliveries.get(receipt.sessionId);
  if (!applyPromptReceipt(state, receipt)) return;
  paintNativePromptReceipts(receipt.sessionId);
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId !== receipt.sessionId) continue;
    clearFloatingInputStuck(bar);
  }
}

ipcRenderer.on('session:prompt-receipt', (_event, receipt) => updateFloatingPromptReceipt(receipt));
function unmarkCardResent(sessionId, ...texts) {
  for (const text of new Set(texts)) { try { require('./turn-error-help').unmarkResentByText({ document, sessionId, text }); } catch { /* 恢复不了只是按钮仍灰 */ } }
}
// 卡片上的「重启会话并重发」接手重发这段原文（renderer/turn-error-help.js）：收起输入框上方同一段原文的重发条，会话在后台时记着的也删掉。
window.__hubForgetResendText = (sessionId, text) => {
  const value = String(text || '').trim();
  if (!sessionId || !value) return;
  const saved = composerResendPending.get(sessionId);
  const list = (Array.isArray(saved) ? saved : saved ? [saved] : []).filter(entry => String(entry?.text || '').trim() !== value);
  if (list.length) composerResendPending.set(sessionId, list); else composerResendPending.delete(sessionId);
  for (const bar of document.querySelectorAll('.floating-input-bar')) if (bar.dataset.sessionId === sessionId) bar._resendStrip?.forgetText(value);
};

// 忙时发出、排在终端里的那条 CLI 没执行（主进程 core/busy-queued-watch.js 判定）：原文放回输入框，挂「确认没收到，重发」条。
// 不自动重发：CLI 可能把它退回了自己的输入框，或已在别处执行，由用户看一眼终端再决定。
function handleQueuedPromptUnsent(payload, { toast = true, uncertain = true } = {}) {
  const sessionId = payload?.sessionId;
  const text = typeof payload?.text === 'string' ? payload.text : '';
  if (!sessionId || !text.trim() || !sessions.has(sessionId)) return false;
  const reason = require('./composer-resend-strip').reasonText(payload.reason, '终端没有执行这条排队的消息');
  const entry = { text, reason, uncertain, submissionId: payload.clientSubmissionId || '' };
  let shown = false, restored = false;
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId !== sessionId) continue;
    const inputBox = bar.querySelector('.floating-input-box');
    // 输入框里已有用户在写的新内容就不覆盖：原文只留在重发条里。
    if (inputBox && !readContenteditablePlainText(inputBox).trim()) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
    if (inputBox && readContenteditablePlainText(inputBox).trim() === text.trim()) restored = true;
    if (bar._resendStrip) { bar._resendStrip.show(entry); shown = true; }
  }
  if (!shown) {
    // 会话在后台：追加进待重发列表（不顶掉先前的），切过去时提示条照样在。
    require('./composer-resend-strip').rememberPending(composerResendPending, sessionId, entry);
    if (!floatingInputDrafts.get(sessionId)) { floatingInputDrafts.set(sessionId, text); restored = true; }
  }
  if (!toast) return true;
  if (restored) showToast(`排队的消息没有执行：${reason}。原文已放回输入框`, 'warning', { sessionId });
  else showToast(`排队的消息没有执行：${reason}。原文在输入框上方的重发条里，输入框里正在写的内容没动`, 'warning', { sessionId });
  return true;
}
ipcRenderer.on('session:queued-prompt-unsent', (_event, payload) => handleQueuedPromptUnsent(payload));

// 报告过「没执行」的那条后来 CLI 又执行了（迟到）：撤下它的重发条；输入框里还原样放着它的话一并清掉，免得重复发。
function handleQueuedPromptExecuted(payload) {
  const sessionId = payload?.sessionId, id = payload?.clientSubmissionId;
  if (!sessionId || !id) return false;
  require('./composer-resend-strip').forgetConfirmed(composerResendPending, sessionId, id);
  const text = String(payload.text || '').trim();
  for (const bar of document.querySelectorAll('.floating-input-bar')) {
    if (bar.dataset.sessionId !== sessionId) continue;
    bar._resendStrip?.clearIfSubmission(id);
    const inputBox = bar.querySelector('.floating-input-box');
    if (text && inputBox && readContenteditablePlainText(inputBox).trim() === text) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
  }
  if (text && floatingInputDrafts.get(sessionId)?.trim() === text) floatingInputDrafts.delete(sessionId);
  // 提示盘点 T22：重发条撤下即反馈，不再另弹自我更正提示。
  return true;
}
ipcRenderer.on('session:queued-prompt-executed', (_event, payload) => handleQueuedPromptExecuted(payload));

ipcRenderer.on('session:command-updated', (_event, event) => {
  requestCardIncrementalRefresh(event.sessionId, { reason: 'command' });
});

ipcRenderer.on('native-agent-item', (_event, event) => {
  markStructuredStreamEvent(event.sessionId);
  if (event.source === 'claude-stream-json') {
    recordNativeContent(sessions.get(event.sessionId), event);
    requestCardIncrementalRefresh(event.sessionId, { reason: 'native-item' });
  }
});

function paintNativePromptReceipts(sessionId) {
  const session = sessions.get(sessionId);
  if (!['codex-app-server', 'claude-stream-json'].includes(session?.runtimeBackend) && session?.channelPrimary !== 'structured') return;
  const local = floatingPromptDeliveries.get(sessionId);
  const structured = session.channelPrimary === 'structured';
  for (const card of document.querySelectorAll('.turn-card.user[data-submission-id]')) {
    if (card.dataset.sessionId !== sessionId) continue;
    const id = card.dataset.submissionId;
    const target = card.querySelector('.turn-prompt-receipt');
    if (!target) continue;
    const settled = structured ? session.channelDelivered?.[id] : null;
    const text = promptReceipt(session, id, { authoritative: card.dataset.receiptAuthoritative === 'true',
      deliveryStatus: card.dataset.deliveryStatus,
      local: settled ? { status: settled } : local?.clientSubmissionId === id ? local : null })
      || (settled ? require('../core/native-feedback').settledReceipt(settled) : '');
    if (target.classList.contains('is-compact')) paintCompactReceipt(target, text);
    else if (target.textContent !== text) target.textContent = text;
  }
}
function paintCompactReceipt(target, text) {
  const badge = require('../core/native-feedback').receiptBadge(text);
  target.hidden = !badge;
  if (!badge) return;
  if (target.textContent !== badge.mark) target.textContent = badge.mark;
  target.title = badge.title; target.setAttribute('aria-label', badge.title); target.dataset.tone = badge.tone;
}
// 结构化会话的排队条目最终结算（主进程 channel-submission-settled：delivered / not-sent / dropped）。回执只认这里，渲染端不自画 ✓：
// 送达 → 时间旁小标 ✓；没发出 → 小标「没发出」、原文放回输入框（输入框里已有新内容就不覆盖）、输入框上方挂「重发」条。
ipcRenderer.on('channel-submission-settled', (_event, payload = {}) => {
  const session = sessions.get(payload.sessionId);
  const id = payload.clientSubmissionId;
  if (!session || session.channelPrimary !== 'structured' || !id) return;
  if (require('./channel-status').settledWithdrawn(payload)) return; // 用户撤回：气泡已由撤回操作处理
  const result = payload.result || {};
  const status = payload.outcome === 'delivered'
    ? (result.unconfirmed ? 'unconfirmed' : result.ok === false ? 'failed' : 'confirmed') : 'not-sent';
  session.channelDelivered = { ...(session.channelDelivered || {}), [id]: status };
  // 送达（含「可能没送到」之后回显迟到确认）：收起这一提交挂着的重发条，会话在后台时记着的也删掉。
  if (status === 'confirmed') {
    require('./composer-resend-strip').forgetConfirmed(composerResendPending, payload.sessionId, id);
    for (const bar of document.querySelectorAll('.floating-input-bar')) if (bar.dataset.sessionId === payload.sessionId) bar._resendStrip?.clearIfSubmission(id);
  }
  const sel = `.turn-card.user[data-submission-id="${CSS.escape(String(id))}"], .turn-card.user[data-client-submission-id="${CSS.escape(String(id))}"]`;
  const cards = [...document.querySelectorAll(sel)].filter(card => card.dataset.sessionId === String(payload.sessionId));
  for (const card of cards) {
    if (card.querySelector('.turn-prompt-receipt')) continue;
    // CodeAgent / DSH 没有原生回执，卡上原本没有小标：结算后在时间旁补一个。
    const badge = document.createElement('span');
    badge.className = 'turn-prompt-receipt is-compact'; badge.setAttribute('role', 'status');
    card.querySelector('.turn-meta')?.after(badge);
    paintCompactReceipt(badge, require('../core/native-feedback').settledReceipt(status));
  }
  paintNativePromptReceipts(payload.sessionId);
  if (status === 'not-sent') {
    const text = typeof payload.text === 'string' ? payload.text : cards[0]?.querySelector('.turn-body')?.textContent || '';
    handleQueuedPromptUnsent({ sessionId: payload.sessionId, text, clientSubmissionId: id,
      reason: result.error || (payload.outcome === 'dropped' ? '会话已关闭' : '这条没有发出') }, { toast: false, uncertain: false });
  }
});

function clearFloatingInputStuck(bar) {
  if (!bar) return;
  const existing = bar.querySelector('.fi-stuck');
  if (existing) existing.remove();
}

function reportFloatingSendFailure(sessionId, inputBox, text, reason, submissionId = '', result = null) {
  const native = sessions.get(sessionId)?.nativeRuntime;
  // 当前发送已由会话卡片提示核对，不再放回待发送框或另给一个重发按钮。
  if (submissionId && native?.submission?.id === submissionId && native.submission.status === 'unknown') return;
  reason = require('./composer-resend-strip').reasonText(require('../core/session-warning').warningText(reason));
  const restored = !!inputBox && !readContenteditablePlainText(inputBox) && !!text;
  if (restored) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
  // 等确认时 CLI 退回了命令行（2026-11-20）：CLI 可能在退出前已经收下这条，重发可能发两遍（Codex 复审），
  // 所以主按钮是「重启会话」，重发降为次按钮并提示先核对；同样列终端最后几行。
  if (result?.error === 'cli-exited') {
    showToast(`发送失败：${reason}。${restored ? '原文已放回输入框。' : ''}`, 'error', { sessionId, resendText: text, resendUncertain: true, terminalTail: Array.isArray(result.terminalTail) ? result.terminalTail : [] });
    inputBox?.closest?.('.floating-input-bar')?._resendStrip?.show({ text, reason, uncertain: true, submissionId });
    return;
  }
  // CodeAgent 卡片模式未接下这条（#171）：说清原因，重发条保留换工具的入口。
  const help = codeAgentStallHelp(sessions.get(sessionId), reason);
  showToast(help ? `${help.text}。${restored ? '原文已放回输入框。' : ''}` : `发送失败：${reason}。${restored ? '原文已放回输入框；' : ''}请先在终端核对是否已收到，再决定是否重发`, 'error', { sessionId });
  inputBox?.closest?.('.floating-input-bar')?._resendStrip?.show({ text, reason, uncertain: true, submissionId, ...(help ? { help } : {}) });
}

function codeAgentStallHelp(session, reason) {
  return require('../core/codeagent-send-stall').stallHelp(session, reason, {
    isMember: s => !!window.__teamUi?.memberInfo?.(s?.id),
    guardReason: require('../core/session-permission-switch').guardReason,
    kindAllowed: require('../core/distribution').kindAllowed });
}

// #171：待核对条和重发条互斥。只带走同一会话、同一提交的用户原文，不占用正在编辑的输入框。
function stallAction(session, submission) {
  const help = codeAgentStallHelp(session, submission.error);
  if (!help?.alt || !submission.id) return null;
  const delivery = floatingPromptDeliveries.get(session.id);
  let text = delivery?.clientSubmissionId === submission.id ? delivery.handoffDraft : null;
  if (!text) {
    const other = sessionSplit?.secondary();
    const turns = session.id === activeSessionId ? window._sessionTurns : other?.sessionId === session.id ? other.turns : null;
    for (const turn of turns?.values() || []) {
      if (turn.role === 'user' && turn.clientSubmissionId === submission.id) {
        text = turn.assistantContext?.userText ?? turn.text;
        break;
      }
    }
  }
  return text ? { label: help.alt, onClick: () => continueInClaudeCode(session.id, text) } : null;
}

// 「改用 Claude Code 继续」（#171，负责人 #183 拍板）：打开现成的新建会话窗口——预选 Claude Code、沿用工作目录，
// 权限、接入方式、工作目录守卫都走窗口原流程；建好后原文放进新会话的输入框，由用户自己点发送。原会话和重发条都不动。
const stallHandoffGate = require('../core/codeagent-send-stall').clickGate(1500);
function continueInClaudeCode(sessionId, text) {
  if (!stallHandoffGate()) return false;
  if (!window.WorkspaceController?.openNewSessionModal) { showToast('新建会话窗口还没准备好，请稍后再点', 'error', { sessionId }); return false; }
  window.WorkspaceController.openNewSessionModal(require('../core/codeagent-send-stall').handoffModalOptions(sessions.get(sessionId), text));
  showToast('已打开新建会话窗口：建好 Claude Code 会话后，这条原文会放进它的输入框，由你点发送', 'info', { sessionId });
  return true;
}
// 新建会话窗口建好会话后，把带过来的原文放进新会话的输入框（workspace-controller 的 handoffDraft）；输入框里已有内容就接在后面。
window.__hubPrefillDraft = (sessionId, text) => {
  const value = String(text || '');
  if (!sessionId || !value.trim()) return;
  const live = liveFloatingBar(sessionId)?.querySelector('.floating-input-box') || null;
  const existing = live ? readContenteditablePlainText(live) : (floatingInputDrafts.get(sessionId) || '');
  const merged = existing.trim() ? existing.replace(/\s+$/, '') + '\n' + value : value;
  if (live) { replaceContenteditableText(live, merged); saveFloatingInputDraft(sessionId, live); }
  else floatingInputDrafts.set(sessionId, merged);
};

// 右下角小提示 / 重启细条抬到输入栏上方（ui-polish.css 的 --hub-input-lift，2026-12-07 复审）：
// - 只看当前屏上看得见的输入栏；没有（会话关了、只读会话、输入栏拆掉）就落回页脚上方的默认位置，不停在旧值；
// - 输入栏折叠时高度是 0，按仍看得见的部分（提示带、展开按钮）算；
// - 抬高有上限：至少给提示留 200px，不顶出窗口上沿。
const HUB_LIFT_DEFAULT = 'calc(var(--hub-footer-height, 36px) + 10px)';
// 同一次切换里，清空面板、拆掉旧输入栏和测量新栏在同一段同步代码里。
// 等本段结束再处理拆除。新栏已实测时沿用结果，真正移除时在绘制前归位。
let detachedLiftPending = false;
function scheduleDetachedInputLift() {
  if (detachedLiftPending) return;
  detachedLiftPending = true;
  queueMicrotask(() => { if (detachedLiftPending) syncHubInputLift(); });
}
function syncHubInputLift() {
  detachedLiftPending = false;
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const root = document.documentElement;
  const shown = el => { if (!el || !el.getClientRects?.().length) return false; const st = getComputedStyle(el); return st.display !== 'none' && st.visibility !== 'hidden'; };
  // 提示固定在窗口右下角：分屏时只看横向落在右下角区域（右边缘在最右 440px 内）的输入栏，取它们最高的顶边（第 2 轮复审）。
  const bars = [...document.querySelectorAll('.floating-input-bar.visible')].filter(b => {
    if (!shown(b)) return false;
    const r = b.getBoundingClientRect();
    return r.width > 0 && r.right >= window.innerWidth - 440;
  });
  let top = Infinity;
  // 群聊有自己的固定输入区，普通会话的浮动输入栏选择器不包含它。
  const group = document.getElementById?.('mr-input-row');
  if (group?.classList?.contains('mr-group-composer') && shown(group)) {
    let rect = group.getBoundingClientRect();
    // 收起时输入区为零高，右下角仍有一个伸出输入区的展开按钮。
    if (!rect.height) {
      const expand = group.querySelector?.(':scope > .composer-expand');
      if (shown(expand)) rect = expand.getBoundingClientRect();
    }
    if (rect.width > 0 && rect.height > 0 && rect.right >= window.innerWidth - 440) top = rect.top;
  }
  for (const bar of bars) {
    const rect = bar.getBoundingClientRect();
    if (rect.height > 0) top = Math.min(top, rect.top);
    for (const part of floatingBarChromeParts(bar)) {
      if (!shown(part)) continue;
      const r = part.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) top = Math.min(top, r.top);
    }
  }
  // 拿不到数值（没有看得见的输入栏）才回默认；提示带顶到窗口上沿（top <= 0）时夹到上限，不归零。
  if (!Number.isFinite(top)) { root.style.setProperty('--hub-input-lift', HUB_LIFT_DEFAULT); return; }
  const cap = Math.max(60, window.innerHeight - 200);
  root.style.setProperty('--hub-input-lift', `${Math.min(cap, Math.ceil(window.innerHeight - Math.max(0, top) + 10))}px`);
}
window.__syncHubInputLift = syncHubInputLift;

function lockFloatingInputBarGeometry(bar) {
  // 收起时量到的是矮栏或 0 高（#2795），不能当展开态的锁定高度；展开时由收起控件的 onResize 补锁（#2667）。
  if (!bar || bar.classList.contains('composer-is-collapsed')) return 0;
  const height = Math.ceil(bar.getBoundingClientRect().height || bar.offsetHeight || 0);
  if (height <= 0) return 0;
  bar.style.setProperty('--fi-layout-h', `${height}px`);
  bar.classList.add('geometry-locked');
  return height;
}

function observeTerminalPanelChrome(panel, bar) {
  if (!panel) return null;
  const header = panel.querySelector('.terminal-header');
  const apply = () => {
    // ResizeObserver can deliver an old session's callback after a switch.
    if (bar && bar.parentNode !== panel) return;
    // offsetHeight 含 border，正是 overlay 需要让开的实际占位。
    // 输入栏 display:none（只读会话）时自然是 0，overlay 就能铺到底。
    panel.style.setProperty('--term-header-h', `${header ? header.offsetHeight : 0}px`);
    const visualHeight = measureFloatingBarVisualHeight(bar);
    // 输入框顶部的失败提示带会伸出输入栏。倒计时在布局里为它留空，消息层只让一次。
    panel.style.setProperty('--fi-overhang-h', Math.max(0, visualHeight - (bar?.offsetHeight || 0)) + 'px');
    panel.style.setProperty('--fi-bar-h', `calc(${visualHeight}px + var(--arc-h, 0px))`);
    // 右下角小提示 / 重启细条抬到输入栏上方用（ui-polish.css 的 --hub-input-lift）：按输入栏顶边实测，不写死高度。
    syncHubInputLift();
  };
  apply();
  if (typeof ResizeObserver !== 'function') return { disconnect() {} };
  const observer = new ResizeObserver(apply);
  if (header) observer.observe(header);
  let childObserver = null;
  if (bar) {
    observer.observe(bar);
    for (const child of floatingBarChromeParts(bar)) observer.observe(child);
    // 后来挂上、收掉的子元素不会触发 ResizeObserver：子元素增删时补量一次
    if (typeof MutationObserver === 'function') {
      // 后挂上的子元素（原生控件面板、命令反馈等）也纳入尺寸观察，它们长高变矮同样重量
      childObserver = new MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1) observer.observe(n);
        apply();
      });
      childObserver.observe(bar, { childList: true });
    }
  }
  return { disconnect() { observer.disconnect(); childObserver?.disconnect(); } };
}

// ── T1 冷杉 v2 · composer 的几个共用小工具 ──────────────────────────────────

// CLI 的输入框以下全是 TUI 装饰（Codex 会在提示符下面再画一行
// 「<模型> <档位> · Context N% left · <cwd>」，Claude 有快捷键提示），
// 它们不是 AI 说的话。2026-09-07 实测：Codex 真问出「你选择 A 还是 B？」时，
// isWaitingForUser 从末尾往回找到的第一句「有意义的话」是那行状态栏，
// 于是判定 waiting=false —— 检测器本身没错，是喂给它的尾巴里混进了装饰。
// 这里在**输入框那一行**把尾巴切断，只把它上面的输出交给同一个检测器。
const COMPOSER_EMPTY_PROMPT_RE = /^[\s│╭─╮╰╯]*[❯›>]\s*$/;
function tailAboveCliPrompt(lines) {
  let cut = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] || '';
    if (PROMPT_PREFIX_RE.test(line) || COMPOSER_EMPTY_PROMPT_RE.test(line)) { cut = i; break; }
  }
  return cut < 0 ? lines : lines.slice(0, cut);
}

// 「等你回答」的第二个证据来源。
//
// 会话级的 attention 信号（sessionNeedsUserInput 读取）目前
// **只有 Claude 的回合结束路径会点亮**：onReplyCompleteFromHook 里跑一次
// isWaitingForUser。Codex 那条 transcript 完成路径不调用它，所以 Codex 真的问了
// 「你选择 A 还是 B？」时，会话状态只是「已完成未读」，composer 只能说「已就绪」
// （2026-09-07 评审实测复现）。
//
// 修 attention 管线要动 Codex 的回合完成路径，那在本车道的文件边界之外；
// 这里在 composer 自己这一层，对**当前终端画面**跑同一个现成检测器
// （terminal-activity-monitor 的 isWaitingForUser，认 y/N 确认、编号选择题、
// 问号结尾三种），只影响 composer 显示，不改会话的全局 attention 状态。
// 侧栏因此仍不会为 Codex 的提问亮灯 —— 那是另一张卡的事。
function detectComposerLiveQuestion(session, runtime) {
  if (isNativeAgent(session)) return null;
  if (!session || !runtime) return null;
  // 已经被权威信号标成「等你输入」的，用不着再猜。
  if (sessionNeedsUserInput(session)) return null;
  // 只在「这一轮已经结束」的状态下探测：跑着的时候屏幕上的问号多半是它自己在思考。
  if (![RUNTIME_COMPLETED, RUNTIME_IDLE, RUNTIME_UNKNOWN].includes(runtime.state)) return null;
  if (!isAiRuntimeSession(session)) return null;
  try {
    const tail = tailAboveCliPrompt(extractTailLines(session.id, 40));
    if (!tail.length) return null;
    const verdict = isWaitingForUser(tail);
    if (!verdict || !verdict.waiting) return null;
    // An idle, unused CLI can display a suggested question in its welcome
    // screen. Keep real startup confirmations/choices, but don't call that
    // suggestion an assistant reply awaiting an answer.
    if (verdict.reason === 'question'
        && require('../core/session-history-state').isFreshSession(session)) return null;
    return {
      waiting: true,
      reason: verdict.reason || null,
      // Codex 用 • 起句，它不在检测器的 AI 标记集合里，会跟着进摘要。
      text: String(verdict.text || '').replace(/^[•·‣▪◦]+\s*/, ''),
      // 只有检测器自己判定是「选择题」时才去解析编号选项；问号结尾那种情况下
      // 屏幕尾巴上的数字多半是正文，解析出来会变成点了会答错的按钮。
      screen: verdict.reason === 'choice' ? tail.slice(-12).join('\n') : '',
    };
  } catch (error) {
    console.warn('[composer] live question probe failed:', error && error.message);
    return null;
  }
}

// 「查看上一轮 ↑」：卡片视图滚到最后一张卡，PTY 视图回到终端底部。
function scrollToLatestTurn(terminal) {
  const overlay = document.getElementById('msg-overlay');
  if (currentView === 'card' && overlay && !overlay.classList.contains('hidden')) {
    const cards = overlay.querySelectorAll(':scope > .turn-card');
    const last = cards[cards.length - 1];
    if (last) {
      cardFollowScroll.pause();
      const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      last.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
      return true;
    }
  }
  if (terminal && typeof terminal.scrollToBottom === 'function') {
    if (navigateCodexTranscript(sessions.get(activeSessionId), terminal, 'bottom')) return true;
    terminal.scrollToBottom();
    return true;
  }
  return false;
}

// 「重连」：复用右键菜单那条恢复动作，休眠走唤醒、其余走 restart-session。
// 这里不新造第三条恢复路径 —— 多一条就多一处会和主进程对不上的状态机。
async function reconnectSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;
  // 绝不弹 alert：模态弹窗会把渲染进程整个冻住，连后续的重试都点不了。
  // 失败信息直接写回状态行，用户就地能看到、也能再点一次。
  const failed = (message) => {
    const base = (session._processLost && session._processLost.reason) || 'CLI 进程已退出';
    session._processLost = { reason: `${base}；重连失败：${message}`, at: Date.now() };
    if (typeof updateFloatingBarState === 'function') updateFloatingBarState();
    scheduleSessionListRender();
  };
  try {
    if (session.status === 'dormant') {
      const resumed = await resumeDormantSession(sessionId, { forceScrollBottom: true });
      if (!resumed) { failed('会话唤醒没有返回结果'); return; }
      // 唤醒成功：把“进程丢了”这笔销掉，否则它会随着会话对象一直带着，
      // 下一次真休眠时输入框会拿一条陈年的退出码当原因念出来。
      const revived = sessions.get(sessionId);
      if (revived) delete revived._processLost;
      if (typeof updateFloatingBarState === 'function') updateFloatingBarState();
      return;
    }
    const result = await restartSessionInPlace(sessionId);
    if (result && result.ok === false) failed(result.message || '会话重启失败');
  } catch (error) {
    failed(error && error.message ? error.message : String(error));
  }
}

// 重启当前打开的会话（右键「重启」、输入框「重连」，2026-11-19 修 5.6.43 反馈「点会话重启后聊天框和左侧功能栏都消失」）。
// 重启 = 主进程先休眠再按原生会话恢复。以前休眠那一刻渲染层把当前会话取消选中、主区只挂上 home-active 和空状态
// （没走真正的回主页），恢复完成时又因「当前选中的不是它」不再切回——主区空白、聊天框不见，切走再切回才正常。
// 这里记下「重启期间保持打开」：休眠时仍选中它、主区显示「正在唤醒」，恢复后由 session-created 照常挂回终端和聊天框。
// 只管用户当前正看着的会话；重启后台会话、或重启期间用户切走了，都不抢画面。
const _restartKeepOpen = new Set();
// 主进程那边会重启会话的操作（跨线路切模型等）：重启期间画面留在这个会话、分屏挂着，不被休眠事件踢回主页（审查 c35e1ff9 P1-2）。
async function holdDuringRestart(sessionId, run) {
  const keepOpen = activeSessionId === sessionId && !activeMeetingId;
  if (keepOpen) _restartKeepOpen.add(sessionId);
  const held = !keepOpen && !!sessionSplit?.hold(sessionId, '正在重启这个会话…');
  let result;
  try { result = await run(); }
  catch (error) { result = null; restartInPlaceFailed(sessionId, error && error.message ? error.message : String(error)); throw error; }
  finally { _restartKeepOpen.delete(sessionId); if (held) await sessionSplit.release(sessionId); }
  // 休眠后没恢复起来：落到失败说明（再点左栏可重试），不留一直转圈的「正在唤醒」；没休眠（如「正在回答」被拦）时 restartInPlaceFailed 不动画面（审查 b1339ac5 P1-1）。
  if (result && result.ok === false) restartInPlaceFailed(sessionId, result.message || '线路切换失败');
  return result;
}
window.__hubHoldDuringRestart = holdDuringRestart;
async function restartSessionInPlace(sessionId) {
  const keepOpen = activeSessionId === sessionId && !activeMeetingId;
  if (keepOpen) _restartKeepOpen.add(sessionId);
  const held = !keepOpen && !!sessionSplit?.hold(sessionId, '正在重启这个会话…');
  let result;
  try {
    result = await ipcRenderer.invoke('restart-session', sessionId);
  } catch (error) {
    result = null;
    restartInPlaceFailed(sessionId, error && error.message ? error.message : String(error));
    throw error;
  } finally {
    _restartKeepOpen.delete(sessionId);
    if (held) await sessionSplit.release(sessionId);
  }
  if (result && result.ok === false) restartInPlaceFailed(sessionId, result.message || '会话重启失败');
  return result;
}
// 输入框「权限」选择框里的「用新权限新建会话」（CodeAgent 终端中途换不了档）：同一工作目录、同一账号、同一思考强度，
// 权限用所选的；建好就切过去，原会话保留在左侧。
async function newSessionWithPermission(sessionId, mode) {
  const s = sessions.get(sessionId);
  const opts = s && require('../core/session-permission-switch').newSessionOpts(s, mode);
  if (!opts) return { ok: false, message: '这个会话没有这一档权限' };
  try {
    const created = await ipcRenderer.invoke('create-session', { kind: String(s.kind || 'codeagent').replace(/-resume$/, ''), opts });
    if (!created?.id) return { ok: false, message: created?.message || created?.error || '原因未知' };
    if (typeof selectSession === 'function') selectSession(created.id);
    return { ok: true, id: created.id };
  } catch (error) { return { ok: false, message: error?.message || String(error) }; }
}
// 输入框「权限」选择框：终端会话按新档重启时和「原地重启」一样保持画面（显示正在唤醒，恢复后挂回），失败落到可唤醒的占位。
async function switchSessionPermission(sessionId, request) {
  const keepOpen = activeSessionId === sessionId && !activeMeetingId;
  if (keepOpen) _restartKeepOpen.add(sessionId);
  // 分屏右屏的会话：按新档重启时右屏原地保持（显示正在重启，起来后挂回），不当成会话关了清空右屏。
  const current = sessions.get(sessionId);
  const restarts = !!current && require('../core/session-permission-switch').routeFor(current, { mode: request?.mode }).route === 'restart';
  const held = !keepOpen && restarts && !!sessionSplit?.hold(sessionId, '正在按新权限重启这个会话…');
  let result;
  try { result = await ipcRenderer.invoke('session:set-permission-mode', request); }
  catch (error) { result = { ok: false, message: error?.message || String(error) }; }
  finally { _restartKeepOpen.delete(sessionId); if (held) await sessionSplit.release(sessionId); }
  if (result && result.ok === false) restartInPlaceFailed(sessionId, result.message || '权限没有切换');
  if (result?.ok && result.terminalClosed) serveTerminalClosedBySwitch(sessionId);
  window.__hubLastPermissionSwitch = { sessionId, at: Date.now(), ...result };
  return result;
}
// 切权限档时后端关掉了这个会话的后台终端（Issue #1005「关掉后台终端并切换」）：正看着它的后台视图退回卡片，
// 不留一块死终端；同时忘掉「已接着的终端」，再点「后台」就按新权限重新接上（复审 P1-1）。
function serveTerminalClosedBySwitch(sessionId) {
  if (serveTerminalSession !== sessionId) return;
  serveTerminalSession = null;
  terminalWarmup.cancel(sessionId);
  if (activeSessionId !== sessionId) return;
  if (sessionSplit?.isBackstage()) { sessionSplit.leaveBackstage(); syncBackstageButton(); rememberBackstageLayoutForSession(sessionId, 'card'); }
  else if (currentView === 'pty') applyViewMode('card');
}
// 报错卡「重启会话」一键修（renderer/hub-error-card.js）走同一条路。
window.__hubRestartSessionInPlace = restartSessionInPlace;
// 报错卡（renderer/turn-error-help.js）按会话类型决定给不给「压缩后继续」、新开会话沿用哪种类型和目录；只给这几个字段。
window.__hubSessionBasics = sessionId => {
  const s = sessions.get(sessionId);
  return s ? { kind: s.kind, cwd: s.cwd || '', workspaceLabel: s.workspaceLabel || '', title: s.title || '', ccSessionId: s.ccSessionId || '', codexSid: s.codexSid || '',
    quotaAuto: require('./turn-error-help').quotaAutoText(s) } : null;
};
// 反馈只诊断当前聚焦的会话，不扫其他会话的内容。
window.__hubFeedbackSessionId = () => getFocusedSessionId();
// 一键反馈优先带哪些日志：正在看的页面；停在会话上时才带会话类型，
// 页面（助理、主页等）开着时后台那个会话和这次问题无关。（2026-12-10 门户页已删，门户待办并入助理页）
window.__hubFeedbackContext = () => {
  const view = String(currentAppToolbarView() || '');
  return require('../core/hub-feedback').feedbackContext({ view, kind: sessions.get(getFocusedSessionId())?.kind });
};
// 报错旁的「去后台」（renderer/hub-error-card.js known:open-backstage）：切到这个会话并打开后台终端，和点顶栏「后台」同一条路。
// 2026-11-26 跳转后台（renderer/backstage-jump.js）也走这里：会话表里暂时没有（后台会话没进侧栏）时先向主进程要一次；
// 分屏接管选中时也直接切到主区，不然从功能页跳过来会被分屏吞掉、停在原页面。
async function ensureSessionKnown(sessionId) {
  if (sessions.has(sessionId)) return true;
  try { const found = (await ipcRenderer.invoke('get-sessions')).find(item => item.id === sessionId); if (found) { sessions.set(sessionId, found); renderSessionList(); } } catch { /* 拿不到就按已关闭处理 */ }
  return sessions.has(sessionId);
}
// 群聊成员双屏按成员 ID 独立挂接/释放真实终端（覆盖 structured / legacy-pilot / pty 三类会话，保留群聊回合保护）。
const _splitAttachedServe = new Set();
const _splitAttachedRelay = new Set();
window.__hubEnsureMemberRealTerminal = async sessionId => {
  const session = sessionId && sessions.get(sessionId);
  if (!session) throw new Error('成员会话尚未就绪，请重试');
  const cls = backstageMatrix.sessionChannelClass(session);
  if (cls === 'structured') {
    const blocked = require('../core/session-channel-wiring').groupTurnTerminalBlock(session);
    if (blocked) throw new Error(blocked);
    const ch = channelUi.statusFor(session);
    if (ch?.channel === 'pty' || ch?.channel === 'pty-attached') {
      terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
      return { ok: true };
    }
    const result = await openRealTerminalFromMenu(sessionId, 'pty');
    if (!result || result.ok === false) throw new Error(result?.error || result?.message || '没能打开成员真实终端');
    if (result.deferred) return { ok: true, deferred: true };
    terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
    return { ok: true };
  }
  if (cls === 'legacy-pilot') {
    const targets = backstageMatrix.legacyTerminalTargets(session, true);
    if (targets.serveTerminal) {
      const cached = terminalCache.get(sessionId);
      const terminal = cached?.terminal;
      const result = await ipcRenderer.invoke('codeagent-serve:terminal', { sessionId, action: 'attach', cols: terminal?.cols, rows: terminal?.rows });
      if (!result?.ok) throw new Error(result?.message || '成员终端连接失败');
      _splitAttachedServe.add(sessionId);
      cached?._codexBackstage?.showTerminal?.();
      if (cached) loadGpuRenderer(cached);
      return { ok: true };
    }
    if (targets.cardRelay) {
      const cached = terminalCache.get(sessionId);
      const result = await ipcRenderer.invoke('card-relay:terminal', { sessionId, action: 'attach' });
      if (result && result.ok === false) throw new Error(result.message || '打开成员真实终端失败');
      _splitAttachedRelay.add(sessionId);
      cached?._codexBackstage?.showTerminal?.();
      if (cached) loadGpuRenderer(cached);
      return { ok: true, pending: !!result?.pending };
    }
  }
  return { ok: true };
};
window.__hubReleaseMemberRealTerminal = sessionId => {
  if (!sessionId) return;
  if (_splitAttachedServe.delete(sessionId) && serveTerminalSession !== sessionId) {
    void ipcRenderer.invoke('codeagent-serve:terminal', { sessionId, action: 'detach' }).catch(() => {});
  }
  if (_splitAttachedRelay.delete(sessionId) && cardRelaySession !== sessionId) {
    void ipcRenderer.invoke('card-relay:terminal', { sessionId, action: 'detach' }).catch(() => {});
  }
};
window.__hubOpenBackstage = async sessionId => {
  if (!sessionId || !(await ensureSessionKnown(sessionId))) return { ok: false };
  for (const key of Object.keys(window)) { if (/^__\w+Hide$/.test(key) && typeof window[key] === 'function') { try { window[key](); } catch { /* 页面已关 */ } } }
  // 目标就是当前主区会话也照样走一遍选中：休眠的要唤醒，分屏时焦点要回到主区（只比编号会跳过这两步）。
  await selectSession(sessionId, { splitBypass: true });
  if (activeSessionId !== sessionId) return { ok: false };
  if (currentView !== 'pty') applyViewMode('pty');
  const openedSession = sessions.get(sessionId);
  let deferred = false;
  if (openedSession && backstageMatrix.sessionChannelClass(openedSession) === 'structured') {
    const ch = channelUi.statusFor(openedSession);
    if (ch?.channel === 'structured') {
      const blocked = require('../core/session-channel-wiring').groupTurnTerminalBlock(openedSession);
      if (blocked) {
        syncBackstageButton();
        return { ok: false, error: blocked };
      }
      const takeover = await openRealTerminalFromMenu(sessionId, 'pty');
      if (!takeover || takeover.ok === false) {
        syncBackstageButton();
        return { ok: false, error: takeover?.error || takeover?.message || '没能打开真实终端' };
      }
      deferred = !!takeover.deferred;
      if (!deferred) terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
    } else if (ch?.channel === 'pty' || ch?.channel === 'pty-attached') {
      terminalCache.get(sessionId)?._codexBackstage?.showTerminal?.();
    }
  }
  noteBackstageOpen(sessionId);
  rememberBackstageLayoutForSession(sessionId, 'pty');
  syncBackstageButton();
  return { ok: currentView === 'pty', ...(deferred ? { deferred: true } : {}) };
};
// 跳转后台的状态点（renderer/backstage-jump.js）：只读会话表里已有的状态，不发 IPC；会话不在表里返回 null（已关闭）。
window.__hubSessionRuntime = sessionId => {
  const s = sessions.get(sessionId);
  if (!s) return null;
  const rt = deriveSessionRuntimeStatus(s, { isRunning: isSessionCardWorking(s) });
  // 只给状态和计时，不给报错原文、等待说明（可能带路径、业务文字）；原文仍在报错区和终端里。
  // 最近一次「有进展」：终端输出、原生结构化内容（nativeFeedback）都算；本轮开始时间兜底，跨回合的旧时间被它盖住。
  const channel = require('./channel-status');
  const state = channelUi.store.get(sessionId);
  const watch = s.nativeRuntime?.liteWatch;
  const last = channel.hasOwnWatch(s)
    ? (watch?.phase === 'stuck' && s.nativeRuntime.state === 'running' ? watch.since : 0)
    : channel.canCheckSilence(s) && !channel.toolRunning(s, state)
      ? Math.max(lastPtyOutputAt.get(sessionId) || 0, channel.lastOutputAt(s, state)) : 0;
  return { state: rt.state, meta: rt.meta, lastOutputAt: last };
};
// 返回条看的是用户实际在操作的会话（分屏时是聚焦的那一屏），不是主区编号。
window.__hubActiveSessionId = () => getFocusedSessionId();
require('./backstage-jump').installBackstageJump({ document, window });
window.__hubPageOpen = () => !!currentAppToolbarView() || [...document.body.classList].some(name => name.endsWith('-page-open'));
// 从规则、进展转进别的页再关掉时，把被它们藏起的会话区或群聊放回来（主页也是会话区的一种样子，不算盖在上面的页）。
window.__hubMainArea = require('./main-area-guard').createMainAreaGuard({
  document, window, meetingState: () => activeMeetingId && (window.MeetingRoom?.getActiveMeetingId?.() === activeMeetingId ? 'shown' : 'opening'),
  pageOnTop: () => { const view = currentAppToolbarView(); return (!!view && view !== '主页') || [...document.body.classList].some(name => name.endsWith('-page-open')); },
});
// 「重启会话并重发」发出去后：输入框里还是那段原文就清掉，免得用户再点一次发成两条；用户已改过的不动。
window.__hubClearFloatingDraftIf = (sessionId, text) => {
  const box = document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(String(sessionId || ''))}"] .floating-input-box`);
  if (!box || readContenteditablePlainText(box).trim() !== String(text || '').trim()) return false;
  replaceContenteditableText(box, ''); floatingInputDrafts.delete(sessionId); saveFloatingInputDraft(sessionId, box);
  return true;
};
// 「仍然发送」（2026-11-30 热修，renderer/hub-error-card.js）：原文和技能已放回这个会话的输入框，点它的发送按钮走正常发送流程
// （临时卡、回执、卡住提示都照常）。
window.__hubForceSendFloating = sessionId => {
  const btn = document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(String(sessionId || ''))}"] .floating-input-send`);
  if (!btn || btn.disabled) return false;
  btn.click();
  return true;
};
// 重启没成功、会话停在休眠：还停在它上面的话，把「正在唤醒」换成失败说明（再点左栏会话可重试），不留一直转圈的占位。
function restartInPlaceFailed(sessionId, message) {
  const session = sessions.get(sessionId);
  if (!session || session.status !== 'dormant') return;
  if (failHeldFallback(sessionId, message)) return;
  session._resumePending = false;
  paintSidebarResumePending(sessionId, false);
  if (activeSessionId === sessionId) showDormantResumePlaceholder(session, new Error(message));
  scheduleSessionListRender();
}

// 换场景（输入框「场景」按钮，2026-10-13）：一律新开一个同设置的会话，场景记在 purpose 上（core/session-scenes.js）。
//   还没开聊：草稿带过去，空会话收起；已经聊过：输入框放好对原会话的引用，原会话保留。
// 新会话的 id 由这里先定好，草稿在会话建出来之前就放进去，输入框一挂上就能看到。
async function switchSessionScene(sessionId, sceneId, inputBox, { fresh }) {
  // 失败给不挡操作的报错提示（D36），原会话与草稿都没动，再点一次「场景」即重试。
  // 通用报错不带 sessionId：避免报错条多出「重启会话」「换模型」这类和文案无关的按钮。
  const alertError = message => showToast(message, 'error');
  const s = sessions.get(sessionId);
  if (!s) return;
  let draft = inputBox && inputBox.isConnected ? readContenteditablePlainText(inputBox).trim() : '';
  if (!fresh) {
    let result;
    try { result = await ipcRenderer.invoke('session-reference:resolve', { sessionId }); }
    catch (error) { result = { ok: false, message: error.message }; }
    if (!result?.ok) { alertError('换场景失败：没拿到这段聊天的记录（' + (result?.message || result?.error || '未知原因') + '）'); return; }
    const line = require('../core/session-reference.js').buildReferenceText({ title: s.title || result.title, kind: s.kind, path: result.path, bytes: result.bytes, cardPath: result.cardPath });
    draft = line + '\n' + (draft ? draft + '\n' : '');
  }
  const newId = require('crypto').randomUUID();
  if (draft) floatingInputDrafts.set(newId, draft);
  const purpose = require('../core/session-scenes').scenePurpose(sceneId);
  const sourceModel = require('../core/session-capabilities').sessionModelId(s);
  const opts = {
    id: newId, cwd: s.cwd,
    ...require('../core/cli-api-profiles').metadata(s),
    ...require('../core/codeagent-model-choice').routeFields(s),
    ...(s.codeagentPoolAccount ? { codeagentPoolAccount: s.codeagentPoolAccount } : {}),
    ...(s.companyProxyAccount ? { companyProxyAccount: s.companyProxyAccount } : {}),
    ...(s.workspaceLabel ? { workspaceLabel: s.workspaceLabel } : {}),
    ...(sourceModel ? { model: sourceModel } : {}),
    ...(sourceModel && String(s.kind).startsWith('codeagent') ? { fixedModel: sourceModel, codeagentModelPick: true } : {}),
    ...(s.effort ? { effort: s.effort } : {}),
    ...(s.codexProfile ? { codexProfile: s.codexProfile } : {}),
    // A new scene is a new conversation: keep its chosen account, never reuse
    // the previous conversation's private runtime/history directory.
    ...(s.claudeProfile ? {claudeProfile:s.claudeProfile, claudeAccountSwitchable:true} : {}),
    ...(typeof s.claudeAutoSwitch === 'boolean' ? {claudeAutoSwitch:s.claudeAutoSwitch} : {}),
    ...(typeof s.fastMode === 'boolean' ? { fastMode: s.fastMode } : {}),
    ...(s.codexSpeedTier ? { codexSpeedTier: s.codexSpeedTier } : {}),
    ...(s.deepseekRoute ? { deepseekRoute: s.deepseekRoute } : {}),
    ...(typeof s.contextMax === 'number' ? { contextMax: s.contextMax } : {}),
    ...(s.contextWindowOverride ? { contextWindowOverride: s.contextWindowOverride } : {}),
    // 换场景沿用这个会话记下的 MCP 档位（没传档位的新会话会按 none 起）。
    ...(s.mcpProfile ? { mcpProfile: s.mcpProfile } : {}),
    ...(purpose ? { purpose } : {}),
  };
  try {
    await ipcRenderer.invoke('create-session', { kind: String(s.kind || '').replace(/-resume$/, ''), opts });
  } catch (error) {
    floatingInputDrafts.delete(newId);
    alertError('换场景失败：' + String(error && error.message || error).replace(/Error invoking remote method '[^']+': (?:Error: )?/, ''));
    return;
  }
  if (fresh) {
    clearFloatingInputDraft(sessionId);
    // 空会话没有任何历史，直接删掉（「关闭」在 Hub 里是休眠，会留在左侧占一行）
    try {
      const result = await ipcRenderer.invoke('delete-session', sessionId);
      if (!result?.ok) console.warn('[scene] 收起空会话失败：', result?.message || result?.error);
      else {
        require('./card-edit-resend').clearStoppedTurns(localStorage, sessionId);
        // 与右键「永久删除」相同：主进程按进程结束发来的 session-closed 会把它标成「进程已退出」留在左侧，这里一并清掉
        sessions.delete(sessionId);
        _deferredSendQueue?.sessionChanged(sessionId);
        require('./sticky-notice').removeSessionNotices(document, sessionId);
        scheduleSessionListRender();
        schedulePersist();
      }
    } catch (error) { console.warn('[scene] 收起空会话失败：', error.message); }
  }
}

// 「引用会话」：选会话或群聊 → 主进程返回它的聊天记录 md（落后于原始记录才先刷新）→ 在输入框末尾追加一行引用。
// 失败给报错提示（不弹模态，D37），不能静默；成功只给轻提示，且绝不替用户按发送。
async function referenceSessionIntoInput(sessionId, inputBox, button, options = {}) {
  const isCurrent = options.isCurrent || (() => inputBox.isConnected);
  const saveDraft = options.saveDraft || (() => saveFloatingInputDraft(sessionId, inputBox));
  const { openSessionPicker, showForkToast } = require('./groupchat-fork-ui.js');
  const { buildReferenceText } = require('../core/session-reference.js');
  // 通用报错不带 sessionId：避免报错条多出「重启会话」「换模型」这类和文案无关的按钮。
  const alertError = message => showToast(message, 'error');
  let rows;
  try {
    rows = await ipcRenderer.invoke('session-reference:list', {
      excludeSessionId: sessionId,
      excludeMeetingId: options.excludeMeetingId || '',
    });
  } catch (error) {
    alertError('读取会话清单失败：' + error.message);
    return;
  }
  if (!isCurrent()) return;
  openSessionPicker({
    document,
    rows: Array.isArray(rows) ? rows : [],
    title: '引用会话 / 群聊',
    hint: '把所选会话或群聊的聊天记录路径插入输入框，接收消息的 AI 会自己去读；可跨 Claude / Codex，不会自动发送。',
    emptyLabel: '没有其他会话或群聊可引用。',
    onPick: async (row) => {
      if (!isCurrent()) return;
      if (button) { button.disabled = true; button.textContent = '引用中…'; }
      try {
        const result = await ipcRenderer.invoke('session-reference:resolve', row.kind === 'meeting'
          ? { meetingId: row.meetingId }
          : { sessionId: row.id });
        if (!result?.ok) { alertError('引用失败：' + (result?.message || result?.error || '未知原因')); return; }
        if (!inputBox.isConnected || !isCurrent()) return;
        const line = buildReferenceText({ title: row.title || result.title, kind: row.kind, path: result.path, bytes: result.bytes, cardPath: result.cardPath });
        appendToContenteditable(inputBox, `${line}\n`);
        saveDraft();
        inputBox.dispatchEvent(new Event('input', { bubbles: true }));
        inputBox.focus();
        showForkToast(document, result.fresh
          ? `已引用「${row.title || result.title || (row.kind === 'meeting' ? '未命名群聊' : '未命名会话')}」，补充你的要求后发送`
          : '已引用；源会话最新的内容可能还没写进记录（例如正在回答中）');
      } catch (error) {
        alertError('引用失败：' + error.message);
      } finally {
        if (button) { button.disabled = false; button.textContent = '引用会话'; }
      }
    },
  });
}

// Single interrupt path for native Claude seats: the ■ button, the terminal's
// Ctrl+C and the group-member stop all have to mean the same thing. Only the
// engine's terminal_reason confirms an interrupt, so a rejected *request* is
// the only thing worth reporting here.
async function interruptNativeClaudeSession(sessionId) {
  try {
    const result = await ipcRenderer.invoke('claude-native:interrupt', { sessionId });
    if (!result?.ok) throw new Error(result?.error || result?.message || '停止请求未确认');
    return true;
  } catch (error) {
    showToast('停止失败：' + error.message, 'error');
    return false;
  }
}

// Electron 41 起 File.path 被删，拖拽也要走 webUtils.getPathForFile。
function droppedFilePath(file) {
  if (!file) return '';
  if (webUtils && typeof webUtils.getPathForFile === 'function') {
    try {
      const resolved = webUtils.getPathForFile(file) || '';
      if (resolved) return resolved;
    } catch { /* 落回 file.path */ }
  }
  return String(file.path || '');
}

// 停止键的可见性判据与改版前一字不差：PTY 字节活动是个有用的状态兜底，
// 但不足以给一个 AI 会话亮出破坏性的 Ctrl+C，必须有权威/强/语义证据。
function composerStopAllowed(session, runtimeTruth) {
  if (!session) return false;
  const truth = runtimeTruth || getSessionRuntimeTruth(session);
  const confidence = truth && truth.confidence;
  return !isAiRuntimeSession(session)
    || [CONFIDENCE_AUTHORITATIVE, CONFIDENCE_STRONG, CONFIDENCE_SEMANTIC].includes(confidence);
}

// 思考档的可选项按**模型**取，不写死一份：codex 的 models_cache.json 里
// gpt-5.6-sol 到 ultra、gpt-5.5 只到 xhigh。目录几乎不变，按 slug 记一份就够。
const _codexEffortCache = new Map();
// Levels the engine itself accepts for /effort, measured on Claude Code 2.1.269.
const CLAUDE_COMPOSER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'auto'];

function composerSupportedEfforts(session) {
  if (session?.runtimeBackend === 'acp' || (session?.agentRuntime === 'pty' && /^deepseek-acp(?:-resume)?$/.test(session.kind))) return require('../core/acp-model-catalog').acpThoughtChoices(session).map(o => o.value);
  const kind = String((session && session.kind) || '').replace(/-resume$/i, '').toLowerCase();
  // A native Claude session changes effort over its own command channel, so the
  // chip is live there; a PTY session still cannot and stays static.
  if (session?.runtimeBackend === 'claude-stream-json') return CLAUDE_COMPOSER_EFFORTS;
  // PTY Claude：经 /effort 命令切换，以 transcript 确认（core/claude-pty-effort.js）。
  if (kind === 'claude' && require('../core/agent-runtime-mode').isPtyAgentSession(session)) return require('../core/claude-pty-effort').PTY_CLAUDE_EFFORTS;
  if (kind !== 'codex') return null;
  const slug = String((session.currentModel && session.currentModel.id) || '').trim();
  if (!slug) return null;
  const webRoute = require('../core/chatgpt-web-models').chatgptWebRoute(slug);
  if (webRoute) return [webRoute.effort];
  // 公司目录由代理生成，不能拿本机同名模型的档位。此路径不读写本机目录缓存。
  const companyLevels = require('../core/api-source-route').companyEffortLevels(session);
  if (companyLevels) return companyLevels;
  if (_codexEffortCache.has(slug)) return _codexEffortCache.get(slug);
  let efforts = null;
  try { efforts = describeCodexModelTuning(slug).efforts || null; }
  catch (error) { console.warn('[composer] codex effort catalog unavailable:', error && error.message); }
  _codexEffortCache.set(slug, efforts);
  return efforts;
}

function openCodeAgentSkillsMenu(sessionId, pane = {}, command = '/skills') {
  const composer = pane.composer || [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === sessionId);
  if (command.toLowerCase() === '/skills') {
    composer?._codeagentSkills?.open();
    return Promise.resolve({ ok: !!composer?._codeagentSkills });
  }
  if (command.toLowerCase() === '/model') {
    const anchor = composer?.querySelector('.composer-model');
    if (anchor) void modelUi.showModelPicker(anchor, sessionId);
    return Promise.resolve({ ok: !!anchor });
  }
  const options = {
    session: sessions.get(sessionId), state: getSessionRuntimeTruth(sessions.get(sessionId)).state,
    openTerminal: async () => {
      if (pane.openTerminal) pane.openTerminal();
      else { if (activeSessionId !== sessionId) await selectSession(sessionId); await openMainBackstage(sessionId); }
    },
    send: text => {
      const request = { sessionId, text, clientSubmissionId: require('node:crypto').randomUUID(), waitForCliReady: true, codeagentInteractiveCommand: true };
      return ipcRenderer.invoke('session:send-prompt', request).then(result => {
        if (result?.code === 'codeagent-input-residual') showToast('终端输入框未能清空，请到终端确认后再发送', 'error', { sessionId });
        return result;
      });
    },
    notify: showToast,
  };
  const skills = require('./composer-codeagent-skills');
  return skills.openTerminalCommand({ ...options, text: command });
}

function mountFloatingInput(sessionId, termContainer, terminal, pane = {}) {
  // 发送/停止/Esc 之后的焦点：卡片视图回输入框，不要进藏在卡片背后的终端。
  const focusAfterSend = () => {
    const target = require('./focus-target').pickFocusTarget({
      nativeAgent: isNativeAgent(sessions.get(sessionId)),
      cardView: pane.isCard ? pane.isCard() : currentView === 'card',
    });
    if (target === 'input') inputBox.focus(); else terminal.focus();
  };
  const bar = document.createElement('div');
  bar.className = 'floating-input-bar';
  const commandFeedback = require('./codex-command-feedback').createCodexCommandFeedback(document, bar);
  let commandFeedbackSequence = 0;
  // 命令没确认执行、或终端里有没发出的内容：提示旁给「打开终端」，点了直接到这个会话的终端。
  const terminalAction = result => (result?.unconfirmed || ['terminal-draft', 'terminal-not-submitted', 'codeagent-command-not-typed'].includes(result?.code)) ? { label: '打开终端', onClick: async () => {
    if (pane.openTerminal) { pane.openTerminal(); return; }
    if (activeSessionId !== sessionId) await selectSession(sessionId);
    await openMainBackstage(sessionId);
  } } : null;
  // 结构化会话：「没有这个命令」提示后原文没动、再按一次 Enter，就当普通话发出去（如「/tmp 满了怎么办」）。
  // 记在输入框元素上（inputBox._slashBypassText），发送函数不多依赖一个外层变量。
  // 结构化会话里不交给引擎的斜杠命令在 Hub 这边办完：选择框、本会话命令清单、改权限档、没有的命令、拦下的命令。
  async function runStructuredSlash(route) {
    const session = sessions.get(sessionId);
    const slash = require('../core/slash-command-route');
    const show = (text, failed = false) => commandFeedback.show(route.raw, text, failed);
    try {
      if (route.action === 'picker' && route.picker === 'model') { await modelUi.showModelPicker(modelChip, sessionId); return; }
      if (route.action === 'picker' && route.picker === 'effort') {
        if (thinkingChip.dataset.interactive === '1' && !thinkingChip.hidden) { thinkingChip.click(); return; }
        show('当前模型没有可选的思考档。'); return;
      }
      if (route.action === 'picker' && route.picker === 'permission') {
        show(`当前权限档：${session?.nativeRuntime?.permissionMode || 'default'}。切换请输入 /permissions 加档位，可选：${slash.CLAUDE_MODES.join(' / ')}。`);
        return;
      }
      if (route.action === 'set-mode') {
        const result = await ipcRenderer.invoke('claude-native:set-permission-mode', { sessionId, mode: route.mode }).catch(error => ({ ok: false, error: error.message }));
        show(result?.ok ? '权限档已切换：' + route.mode : '没切换成功：' + (result?.error || '引擎未确认'), !result?.ok);
        return;
      }
      if (route.action === 'help') { show(slash.helpText({ kind: session?.kind, engineCommands: session?.nativeRuntime?.capabilities?.commands || [] })); return; }
      if (route.action === 'unknown') { show(slash.unknownText(route, route.family === 'codeagent' ? 'CodeAgent' : 'Claude')); return; }
      if (route.action === 'blocked') {
        show(slash.blockedText(route));
        if (route.badModel) await modelUi.showModelPicker(modelChip, sessionId);
        return;
      }
    } catch (error) { show('命令没办成：' + error.message, true); }
  }
  bar.dataset.sessionId = sessionId;
  // 发送失败后挂在输入框上方的「重发」条：重发交回本输入框的 sendInput（session:send-prompt 闭环）。
  // 会话已记着待重发的原文时，重发条一建好就会画出来、问「原文在不在输入框里」——那时输入框还没建：
  // 经 resendBoxRef 读，没建好就答「不在」，草稿放回后再刷新一次（以前直接读 inputBox 会抛错，整个输入栏建不出来）。
  let resendBoxRef = null;
  const resendToggle = document.createElement('button');
  resendToggle.type = 'button';
  resendToggle.className = 'composer-status-action';
  resendToggle.hidden = true;
  bar._resendStrip = require('./composer-resend-strip').createResendStrip(document, bar, {
    foldToggle: resendToggle,
    onWarningChange: visible => {
      if (sessions.get(sessionId)?.channelPrimary === 'structured') channelUi.setWarningVisible(sessionId, visible);
    },
    store: composerResendPending, key: sessionId, waits: composerWaits,
    openBackstage: () => {
      if (pane.openTerminal) pane.openTerminal();
      else void openMainBackstage(sessionId);
    },
    inputHas: text => !!resendBoxRef && !!String(text || '').trim() && readContenteditablePlainText(resendBoxRef).trim() === String(text).trim(),
    // 输入框空着或里面就是这段原文：放回再按正常发送走；输入框里是用户新写的草稿：不动它，直接发这条原文。
    resend: text => {
      // 这段原文从这里重发了：同会话「后端已退出」卡上的「重启会话并重发」变为不可用（renderer/turn-error-help.js），同一条不发两遍。
      try { require('./turn-error-help').markResentByText({ document, window, sessionId, text }); } catch { /* 标不上只是卡片按钮还亮着 */ }
      const current = readContenteditablePlainText(inputBox).trim();
      if (!current || current === String(text).trim()) {
        if (!current) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        sendInput();
      } else sendInput(text);
    },
    // CodeAgent 卡住时的第二个出路（#171）。
    alt: text => continueInClaudeCode(sessionId, text),
  });
  // 重发条又挂出同一段原文（刚才那次没发出去）：卡片上被标「已重发」的按钮恢复可点（renderer/turn-error-help.js）。
  { const strip = bar._resendStrip, show = strip.show;
    strip.show = entry => { show(entry); try { require('./turn-error-help').unmarkResentByText({ document, sessionId, text: entry?.text }); } catch { /* 恢复不了只是按钮仍灰 */ } }; }
  // Lite 输入框 Esc 停止前的检查：有可见的对话框、模态层、菜单或浮层时不停（Esc 交给它们关闭）。
  const LITE_ESC_OVERLAYS = 'dialog[open],[role="dialog"],[role="menu"],[role="listbox"],[aria-modal="true"],.modal,.modal-overlay,.popover,.dropdown-menu,.context-menu,.slash-picker,.mention-picker';
  const liteEscOverlayOpen = () => [...document.querySelectorAll(LITE_ESC_OVERLAYS)].some(el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  });
  const reviewToggle = document.createElement('button');
  reviewToggle.type = 'button';
  reviewToggle.className = 'composer-status-action';
  reviewToggle.hidden = true;
  const codexControls = createCodexNativeControls({
    reviewToggle, stallAction,
    sessionId, invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    openExternal: url => shell.openExternal(url),
    // 输入框上方细条里的「看后台」「在后台终端查看」：和顶栏「后台」按钮一样整屏切到后台终端（2026-12-07 用户：点后台要跳转后台，不要两列并行）。
    // 左右并排仍可在「后台显示方式」菜单里选。分屏右侧会话的输入栏也挂这一行：__hubOpenBackstage 会先把它切到主区再开后台，
    // 不能因为它不是主区会话就什么都不做（2026-12-07 审查 P1）。
    openBackstage: async () => {
      const result = await window.__hubOpenBackstage?.(sessionId);
      if (!result?.ok) throw new Error('没能切到后台终端，请点顶栏的「后台」');
    },
    queueVisible: () => activeSessionId===sessionId && currentView==='card',
    queueBubble: (entry,row) => {
      if (activeSessionId!==sessionId || currentView!=='card') return null;
      const card=mountOptimisticUserCard(sessionId,entry.preview,sessions.get(sessionId)?.kind,{clientSubmissionId:entry.id});
      return channelUi.markDshQueued(card,entry,row) ? card : null;
    },
    // CodeAgent-Lite 排队消息「撤回」：原文放回输入框（已有草稿就接在后面），光标放到末尾。
    restoreDraft: text => {
      const current = readContenteditablePlainText(inputBox).trim();
      replaceContenteditableText(inputBox, current ? current + '\n' + text : text);
      placeCaretAtContenteditableEnd(inputBox);
      saveFloatingInputDraft(sessionId, inputBox);
      inputBox.focus();
    },
  });
  bar.append(codexControls.element);
  if (sessions.get(sessionId)?.channelPrimary === 'structured') syncChannelTerminalStdin(sessionId);
  else if (isNativeAgent(sessions.get(sessionId)) && sessions.get(sessionId)?.codeagentRunMode !== 'serve') terminal.options.disableStdin = true;

  // ↑/↓ 召回发过的消息。模块缺席（脚本没加载）时整块功能静默关闭，
  // 输入框其余行为一字不变 —— 历史是增强，不该成为新的单点故障。
  const historyApi = (typeof window !== 'undefined' && window.FloatingInputHistory) || null;
  const inputHistory = historyApi
    ? historyApi.createFloatingInputHistory({ storage: window.localStorage })
    : null;
  const historyCursor = inputHistory
    ? inputHistory.createCursor(sessionId)
    : { isBrowsing: () => false, older: () => null, newer: () => null, reset() {}, invalidate() {} };
  bar._codeagentInputHistoryChanged = () => historyCursor.invalidate();
  let applyingHistory = false;
  let editResendHistoryReady = false;
  bar._editResendHistoryChanged = () => { historyCursor.invalidate(); editResendHistoryReady = true; };
  function applyHistoryText(text) {
    applyingHistory = true;
    try {
      replaceContenteditableText(inputBox, text);
      placeCaretAtContenteditableEnd(inputBox);
      saveFloatingInputDraft(sessionId, inputBox);
    } finally {
      applyingHistory = false;
    }
  }

  const inputBox = document.createElement('div');
  inputBox.className = 'floating-input-box';
  inputBox.contentEditable = 'true';
  resendBoxRef = inputBox;
  if (require('../core/composer-slash-family').slashFamily(sessions.get(sessionId)) || isCodeAgentKind(sessions.get(sessionId)?.kind)) inputBox.dataset.placeholderBase = '输入消息，/ 查看命令和技能…';
  const composerKeys = require('./composer-enter-key');
  inputBox.setAttribute('data-placeholder', composerKeys.placeholderFor(composerKeys.readMode(localStorage), inputBox.dataset.placeholderBase || undefined));
  if (!floatingInputDrafts.has(sessionId)) {
    try {
      const draft = require('./composer-codeagent-skills').readSkillDraft(localStorage, sessionId, sessions.get(sessionId));
      if (draft) floatingInputDrafts.set(sessionId, draft.text);
    } catch (error) { console.warn('[skill-draft] read failed:', error.message); } // 提示盘点 T01：读不到用户无可操作，只记日志
  }
  if ((isNativeSession(sessions.get(sessionId)) || isPtyAgentSession(sessions.get(sessionId))) && !floatingInputDrafts.has(sessionId)) {
    try { const saved=localStorage.getItem('codex-native-draft:'+sessionId);if(saved)floatingInputDrafts.set(sessionId,saved); }
    catch(error){console.warn('[codex-draft] read failed:',error.message);}
  }
  if (!floatingInputDrafts.has(sessionId) && (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json' || isPtyAgentSession(sessions.get(sessionId)))) {
    try {
      const saved = localStorage.getItem('hub.claude-native.draft.v1:' + sessionId);
      if (saved) floatingInputDrafts.set(sessionId, saved);
    } catch (error) { console.warn('[draft] read failed:', error.message); } // 提示盘点 T30
  }
  if (floatingInputDrafts.has(sessionId)) {
    restoreComposerText(sessionId, inputBox, floatingInputDrafts.get(sessionId));
  }
  // 先接上原生草稿库、等它读完库里的稿，再把上次排队的原文合进来：读完前就改框会被判成「另一份草稿」冲突锁死（审查 r4 P1-3）。
  { const reclaim = () => { if (inputBox.isConnected === false) return; try { reclaimDeferredText(sessionId, inputBox); } catch (error) { console.warn('[deferred-send] reclaim failed:', error.message); } };
    let draftCtl = null;
    try { draftCtl = attachNativeDraft(sessionId, inputBox); } catch (error) { console.warn('[deferred-send] draft attach failed:', error.message); }
    if (draftCtl?.ready) Promise.resolve(draftCtl.ready).catch(() => {}).finally(reclaim); else reclaim(); }
  bar._resendStrip.refresh();
  function ensureCodeAgentInputRecovery() {
    if (bar._codeagentInputRecovery) return bar._codeagentInputRecovery;
    if (!isCodeAgentKind(sessions.get(sessionId)?.kind) || sessions.get(sessionId)?.codeagentRunMode === 'serve') return null;
    const recovery = require('./composer-codeagent-input');
    bar._codeagentInputRecovery = recovery.createCodeAgentInputRecovery({
      notify: showToast, sessionId,
      invoke: (channel, payload) => ipcRenderer.invoke(channel, { ...payload, sessionId }),
      isRunning: () => recovery.codeAgentCanStop(sessions.get(sessionId), getSessionRuntimeTruth(sessions.get(sessionId)).state),
    });
    return bar._codeagentInputRecovery;
  }
  ensureCodeAgentInputRecovery();

  const bridgeToolbar = document.createElement('div');
  bridgeToolbar.className = 'fi-bridge-toolbar';
  bridgeToolbar.setAttribute('aria-label', '会话工具');
  const toolbarSession = sessions.get(sessionId);
  if (toolbarSession && supportsForkSession(toolbarSession)) {
    const branchBtn = document.createElement('button');
    branchBtn.type = 'button';
    branchBtn.className = 'fi-bridge-fork';
    branchBtn.textContent = '分支';
    branchBtn.title = '创建继承当前上下文的独立会话 (Ctrl+Shift+B)';
    branchBtn.setAttribute('aria-label', '创建当前会话分支');
    branchBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      void keyboardShortcuts.forkSession(sessionId);
    });
    bridgeToolbar.appendChild(branchBtn);
  }
  // 引用会话：跨 CLI（Claude ↔ Codex）拿另一个会话的上下文。只往输入框写一行
  // 聊天记录 md 的路径，由目标 agent 自己去读；不自动发送。见 core/session-reference.js。
  const referenceBtn = document.createElement('button');
  referenceBtn.type = 'button';
  referenceBtn.className = 'fi-bridge-reference';
  referenceBtn.textContent = '引用会话';
  referenceBtn.title = '选一个会话或群聊，把它的聊天记录路径插入输入框，让当前 AI 读取其上下文（可跨 Claude / Codex）';
  referenceBtn.setAttribute('aria-label', '引用其他会话或群聊的上下文');
  referenceBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    void referenceSessionIntoInput(sessionId, inputBox, referenceBtn);
  });
  bridgeToolbar.appendChild(referenceBtn);

  // ── T1 冷杉 v2 · composer 状态行 ─────────────────────────────────────────
  // 舞台头部的状态徽章和这一行说的是同一件事，所以两者共用
  // buildComposerStatusModel 的同一个结论（见 session-runtime-status.js）。
  // 复制一份判据 = 两个地方迟早说出互相矛盾的话。
  const statusRow = document.createElement('div');
  statusRow.className = 'composer-status';
  const statusDot = document.createElement('span');
  statusDot.className = 'composer-status-dot';
  statusDot.setAttribute('aria-hidden', 'true');
  const statusText = document.createElement('span');
  statusText.className = 'composer-status-text';
  let wakeErrorTip = '';
  const statusDetail = document.createElement('span');
  statusDetail.className = 'composer-status-detail';
  statusDetail.hidden = true;
  const statusAction = document.createElement('button');
  statusAction.type = 'button';
  statusAction.className = 'composer-status-action';
  statusAction.hidden = true;
  statusAction.addEventListener('click', (event) => {
    event.stopPropagation();
    const kind = statusAction.dataset.actionKind || '';
    if (kind === 'scroll-latest') { if (pane.history) pane.history(); else scrollToLatestTurn(terminal); return; }
    // 唤醒失败的「重试」：点下去状态行立刻变「重试中…」（wakeSurface.retry 负责置灰与恢复）。
    if (kind === 'wake-retry') { wakeSurface.retry(sessionId); return; }
    if (kind === 'reconnect') { void reconnectSession(sessionId); return; }
    // 长时间无输出时「点这里打开真实终端」与「后台」使用同一入口。
    if (kind === 'channel-open-backstage') {
      if (activeSessionId === sessionId && currentView !== 'pty') void openMainBackstage(sessionId);
      return;
    }
    // 「打开后台」与左键「后台」同一入口：副窗格要连画面一起切到终端。
    if (kind === 'channel-takeover-now' && statusAction.dataset.to === 'force' && activeSessionId !== sessionId
      && sessionSplit?.secondary?.()?.sessionId === sessionId) { void openSecondaryBackstage(sessionSplit.secondary(), { to: 'force' }); return; }
    if (kind === 'channel-takeover-now') { void channelTakeover(sessionId, statusAction.dataset.to || 'send-now'); return; }
    if (kind === 'rejoin-backstage') {
      statusAction.disabled = true;
      void ipcRenderer.invoke('codex:native-action', { sessionId, action: 'rejoin-backstage' })
        .then(result => { if (!result?.ok || result.result?.ok === false) showToast('重新接上失败：' + (result?.result?.message || result?.message || '未确认'), 'error'); })
        .catch(error => showToast('重新接上失败：' + error.message, 'error'))
        .finally(() => { statusAction.disabled = false; });
      return;
    }
    if (kind === 'quota-resume-now') {
      statusAction.disabled = true;
      void ipcRenderer.invoke('claude-native:quota-resume-now', { sessionId })
        .then(result => { if (!result?.ok) showToast('继续失败：' + (result?.message || result?.error || '未确认'), 'error'); })
        .catch(error => showToast('继续失败：' + error.message, 'error'))
        .finally(() => { statusAction.disabled = false; });
      return;
    }
    // 「核对上次任务」：只读原生历史，登记「不重发」。旧任务不会被重发，
    // 也不会被说成成功；失败就弹出来，不允许静默。
    if (kind === 'claude-reconcile') {
      statusAction.disabled = true;
      void ipcRenderer.invoke('claude-native:reconcile-history', { sessionId })
        .then(result => { if (!result?.ok) showToast('核对失败：' + (result?.message || result?.error || '未确认'), 'error'); })
        .catch(error => showToast('核对失败：' + error.message, 'error'))
        .finally(() => { statusAction.disabled = false; });
    }
  });
  // 上一轮失败的细提示（2026-11-27 失败提示降噪）：状态行只放一句话 +「重连」「详情」「×」，
  // 原文、时间、退出前屏幕最后几行收在「详情」里；× 只关这一次，下次真失败照常提示。
  const failToggle = document.createElement('button');
  failToggle.type = 'button';
  failToggle.className = 'composer-fail-btn composer-fail-toggle';
  failToggle.textContent = '详情';
  failToggle.hidden = true;
  const failClose = document.createElement('button');
  failClose.type = 'button';
  failClose.className = 'composer-fail-btn composer-fail-close';
  failClose.textContent = '×';
  failClose.title = '关闭这条提示（下次失败仍会提示；设置里可整体关闭）';
  failClose.setAttribute('aria-label', '关闭失败提示');
  failClose.hidden = true;
  // 账号没有 CodeAgent 权限时（core/session-status-summary.js failure.freeModel，2026-12-11）：状态行就地「改用免费模型」。
  // 点击由 renderer/hub-error-card.js 统一处理（known:use-free-model）：按钮上实时写进度，失败在旁边留一行原因和下一步按钮，
  // 成功后打开新建会话并选好免费模型。
  const FAIL_FREE_LABEL = '改用免费模型';
  const failFree = document.createElement('button');
  failFree.type = 'button';
  failFree.className = 'composer-status-action composer-fail-free';
  failFree.dataset.hubErrAct = 'known:use-free-model';
  failFree.dataset.freePrefer = 'dsh'; // 免费线外壳按推荐外壳选（renderer/use-free-model.js preferDsh，偏好见 launch-free-shell-hint.js FREE_LINE_PREFERRED）
  failFree.textContent = FAIL_FREE_LABEL;
  failFree.hidden = true;
  const failFreeBusy = () => failFree.disabled && failFree.textContent !== FAIL_FREE_LABEL && !/^已改用/.test(failFree.textContent);
  const failDetail = document.createElement('div');
  failDetail.className = 'composer-fail-detail';
  failDetail.hidden = true;
  let failDetailKey = '';
  const collapseFailDetail = () => { failDetail.hidden = true; failToggle.setAttribute('aria-expanded', 'false'); };
  failToggle.addEventListener('click', (event) => {
    event.stopPropagation();
    failDetail.hidden = !failDetail.hidden;
    failToggle.setAttribute('aria-expanded', String(!failDetail.hidden));
  });
  failClose.addEventListener('click', (event) => {
    event.stopPropagation();
    const session = sessions.get(sessionId);
    if (!session) return;
    session.failNoticeDismissedKey = failDetailKey;
    collapseFailDetail();
    paintComposer(session);
  });
  failDetail.addEventListener('click', (event) => {
    const btn = event.target && event.target.closest && event.target.closest('[data-fail-act]');
    if (!btn) return;
    event.stopPropagation();
    if (btn.dataset.failAct !== 'backstage') return;
    collapseFailDetail();
    // 和状态行「打开终端」同一条路：就地切到终端视图，分屏右侧也不拆。
    if (pane.openTerminal) pane.openTerminal();
    else if (typeof window.__hubOpenBackstage === 'function') void window.__hubOpenBackstage(sessionId);
  });
  function paintFailNotice(failure) {
    statusRow.classList.toggle('has-fail', !!failure);
    failToggle.hidden = !failure;
    failClose.hidden = !failure;
    failFree.hidden = !(failure && failure.freeModel);
    // 失败提示没了（× 关掉、新一轮开始）或换了一次新的失败：上一次「改用免费模型」留下的失败原因行收掉，
    // 按钮回到初始状态（复审 P1-2：原来放在提前 return 之后，关掉提示后原因行会一直留着）。正在接免费模型时不打断。
    if (!failFreeBusy() && (!failure || failDetailKey !== failure.key)) {
      statusRow.querySelector(':scope > .hub-free-model-fail')?.remove();
      failFree.textContent = FAIL_FREE_LABEL; failFree.disabled = false;
    }
    if (!failure) { collapseFailDetail(); failDetail.replaceChildren(); failDetailKey = ''; return; }
    if (failDetailKey === failure.key && failDetail.childElementCount) return;
    failDetailKey = failure.key;
    const time = failure.at ? new Date(failure.at).toLocaleTimeString('zh-CN', { hour12: false }) : '时间未知';
    const head = document.createElement('div');
    head.className = 'composer-fail-detail-head';
    head.textContent = `${time} · ${require('../core/session-warning').warningText(failure.message) || '没有拿到具体原因'}`;
    const parts = [head];
    if (failure.tail && failure.tail.length) {
      const pre = document.createElement('pre');
      pre.className = 'composer-fail-detail-tail';
      pre.textContent = failure.tail.join('\n');
      parts.push(pre);
    }
    const foot = document.createElement('div');
    foot.className = 'composer-fail-detail-foot';
    const open = document.createElement('button');
    open.type = 'button';
    open.dataset.failAct = 'backstage';
    open.textContent = '去后台看终端';
    foot.append(open);
    // 「已记入诊断日志」那行是技术细节，不再显示（2026-12-05 提示降级 B09）；日志照常写。
    parts.push(foot);
    failDetail.replaceChildren(...parts);
  }
  // 会话说明 ⓘ（2026-12-04 提示降级）：只是告知、不用动手的 persistent 提示收在这里，悬停看最近几条，点开展开。
  const infoNotesBtn = document.createElement('button');
  infoNotesBtn.type = 'button';
  infoNotesBtn.className = 'composer-info-notes';
  infoNotesBtn.textContent = 'ⓘ';
  infoNotesBtn.hidden = true;
  const infoNotesDetail = document.createElement('div');
  infoNotesDetail.className = 'composer-info-notes-detail';
  infoNotesDetail.hidden = true;
  infoNotesBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    infoNotesBtn.classList.remove('is-new');
    if (infoNotesDetail.hidden) require('./session-info-notes').renderInfoNotesDetail(document, infoNotesDetail, sessionId);
    infoNotesDetail.hidden = !infoNotesDetail.hidden;
    infoNotesBtn.setAttribute('aria-expanded', String(!infoNotesDetail.hidden));
  });
  const noticeClose = document.createElement('button');
  noticeClose.type = 'button';
  noticeClose.className = 'composer-fail-btn composer-fail-close';
  noticeClose.textContent = '×';
  noticeClose.hidden = true;
  noticeClose.title = '关闭提示';
  noticeClose.setAttribute('aria-label', noticeClose.title);
  let dismissedNotice = '';
  noticeClose.addEventListener('click', event => {
    event.stopPropagation();
    dismissedNotice = noticeClose.dataset.key;
    const session = sessions.get(sessionId);
    if (session) paintComposer(session);
  });
  statusRow.append(statusDot, statusText, statusDetail, noticeClose, reviewToggle, resendToggle, infoNotesBtn, failFree, statusAction, failToggle, failClose);

  // 快捷答复只把文本填进输入框并聚焦，**绝不自动发送** —— 替用户按下发送
  // 是这个界面最不该做的事：解析错一次就等于替他答错一次。
  const quickReplyRow = document.createElement('div');
  quickReplyRow.className = 'composer-quick-replies';
  quickReplyRow.hidden = true;
  quickReplyRow.addEventListener('click', (event) => {
    const chip = event.target && event.target.closest && event.target.closest('.composer-quick-reply');
    if (!chip) return;
    event.stopPropagation();
    replaceContenteditableText(inputBox, chip.dataset.reply || '');
    placeCaretAtContenteditableEnd(inputBox);
    saveFloatingInputDraft(sessionId, inputBox);
    inputBox.dispatchEvent(new Event('input', { bubbles: true }));
    inputBox.focus();
  });

  // 附件选择与拖入共用文件准备流程，大图发送 Hub 内的缩小副本。
  const attachBtn = document.createElement('button');
  attachBtn.type = 'button';
  attachBtn.className = 'composer-chip composer-chip-icon composer-attach';
  attachBtn.title = '添加附件';
  attachBtn.setAttribute('aria-label', '添加附件');
  attachBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5 12.5 20a5 5 0 0 1-7-7l8.5-8.5a3.5 3.5 0 0 1 5 5L10.5 18"/></svg>';
  attachBtn.hidden = false;

  // 模型 chip：不重造选择器，直接把现有的挂载函数接到它上面。
  // 头部徽章本卡先保留（T2 才删），两处指向同一个 controller。
  const modelChip = document.createElement('button');
  modelChip.type = 'button';
  modelChip.className = 'composer-chip composer-model';
  modelChip.hidden = true;
  const modelChipLogo = document.createElement('span');
  modelChipLogo.className = 'composer-model-logo';
  modelChipLogo.setAttribute('aria-hidden', 'true');
  const modelChipLabel = document.createElement('span');
  modelChipLabel.className = 'composer-chip-label';
  const modelChipCaret = document.createElement('span');
  modelChipCaret.className = 'composer-chip-caret';
  modelChipCaret.setAttribute('aria-hidden', 'true');
  modelChipCaret.textContent = '▾';
  modelChip.append(modelChipLogo, modelChipLabel, modelChipCaret);
  const actualModelLabel = document.createElement('span');
  actualModelLabel.className = 'composer-actual-model';
  actualModelLabel.hidden = true;
  attachModelPickerHandler(modelChip, sessionId);
  // 窄窗口下顶栏面包屑会被挤没，里面的 Agent 标识跟着看不见（2026-11-21 隔离实测：宽度 1100 起被截掉）。
  // 输入框下方补一个同样的标识，只在窄窗口显示（styles/composer.css 的 .composer-agent-tag）。
  const composerAgentTag = document.createElement('span');
  composerAgentTag.className = 'composer-agent-tag';
  {
    const s = sessions.get(sessionId);
    const label = s ? require('../core/ai-kinds').getAgentLabel(require('../core/session-capabilities').runtimeKindForSession(s) || s.kind) : '';
    composerAgentTag.textContent = label;
    if (label) { const logo = document.createElement('span'); logo.className = `ai-logo logo-${String(s.kind).replace(/-resume$/, '').replace(/^deepseek-acp$/, 'deepseek')}`; logo.setAttribute('aria-hidden', 'true'); composerAgentTag.prepend(logo); }
    if (composerAgentTag.hidden !== !label) composerAgentTag.hidden = !label;
    if (label) composerAgentTag.title = `这个会话由 ${label} 运行`;
  }

  // 走哪条线、用的哪个号（原在顶栏）：跟在模型后面，由 paintComposerRoutes 填。
  const composerRouteTag = document.createElement('span');
  composerRouteTag.className = 'composer-route';
  composerRouteTag.dataset.sessionId = sessionId;
  composerRouteTag.hidden = true;
  queueMicrotask(paintComposerRoutes);
  // 思考档 chip：只对**实测**支持的 CLI 渲染，判据在 composerThinkingChip。
  // Codex 的档位和模型在同一个原生面板里选，所以点它复用同一个选择器；
  // 原生 Claude 走 claude-native:set-effort；PTY Claude 没有会话内改档的通路，
  // 只显示不可点，不新造写 PTY 的路径。
  const thinkingChip = document.createElement('button');
  thinkingChip.type = 'button';
  thinkingChip.className = 'composer-chip composer-thinking';
  thinkingChip.hidden = true;
  const thinkingChipLabel = document.createElement('span');
  thinkingChipLabel.className = 'composer-chip-label';
  const thinkingChipCaret = document.createElement('span');
  thinkingChipCaret.className = 'composer-chip-caret';
  thinkingChipCaret.setAttribute('aria-hidden', 'true');
  thinkingChipCaret.textContent = '▾';
  thinkingChip.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>';
  thinkingChip.append(thinkingChipLabel, thinkingChipCaret);
  thinkingChip.addEventListener('click', (event) => {
    event.stopPropagation();
    if (require('../core/chatgpt-web-models').isChatgptWebModel(sessions.get(sessionId)?.currentModel?.id)) {
      void modelUi.showModelPicker(thinkingChip, sessionId);
      return;
    }
    if (thinkingChip.dataset.interactive !== '1') return;
    const current = sessions.get(sessionId);
    const chip = composerThinkingChip(current, { supportedEfforts: composerSupportedEfforts(current) });
    if (!chip.interactive) return;
    modelUi.showEffortPicker(thinkingChip, sessionId, { efforts: chip.options });
  });

  // 2026-07-19 maintainer · 方案C：ctx chip（发送前看到成本）+ 运行中红色中断钮（发 \x03=SIGINT）
  const speedChip = document.createElement('button');
  const taskChip = document.createElement('button');
  taskChip.type = 'button';
  taskChip.className = 'composer-chip composer-task-mode';
  taskChip.hidden = true;
  taskChip.addEventListener('click', async event => {
    event.stopPropagation();
    if (taskChip.disabled || taskChip.hidden) return;
    const taskMode = taskChip.dataset.mode === 'lean' ? 'standard' : 'lean';
    taskChip.disabled = true;
    try {
      const result = await ipcRenderer.invoke('session:set-task-mode', { sessionId, taskMode });
      if (!result?.ok) throw new Error(result?.message || '任务模式切换失败，请重试。');
      const session = sessions.get(sessionId);
      if (session) {
        session.taskMode = result.taskMode;
        scheduleFloatingBarState();
        schedulePersist();
      }
      showToast('下次发送使用' + (taskMode === 'lean' ? '精简' : '标准') + '模式，当前任务保持原设置。');
    } catch (error) { showToast(error.message, 'error'); }
    finally { taskChip.disabled = false; }
  });
  const nativeChip = document.createElement('button');
  nativeChip.type = 'button';
  nativeChip.className = 'composer-chip composer-codeagent-native';
  nativeChip.hidden = true;
  nativeChip.textContent = '另开原生';
  nativeChip.title = '在同目录打开本机 CodeAgent，沿用 CLI 账号、模型和权限。原会话保留，不转发对话和草稿。';
  const canOpenNative = session => isCodeAgentKind(session?.kind) && !!session.cwd &&
    !session.codeagentRemote && !session.hubTeamMember && !session.codeagentMemberCard &&
    !session.meetingId && !session.purpose && !session.workspaceGuard && !session.readOnly;
  nativeChip.addEventListener('click', async event => {
    event.stopPropagation();
    const session = sessions.get(sessionId);
    if (nativeChip.hidden || nativeChip.disabled || !canOpenNative(session)) return;
    nativeChip.disabled = true;
    nativeChip.textContent = '启动中…';
    try {
      const preflight = window.__hubMemoryPressureBar?.confirmBeforeCreate;
      if (typeof preflight === 'function') {
        const choice = await preflight({ kind: 'codeagent', runMode: 'pty' });
        if (!choice || choice.proceed === false) return;
      }
      if (!canOpenNative(sessions.get(sessionId))) return;
      await ipcRenderer.invoke('create-session', { kind: 'codeagent', opts: {
        taskMode: 'native', cwd: session.cwd, workspaceLabel: session.workspaceLabel,
      } });
    } catch (error) { showToast(error.message || '原生 CodeAgent 启动失败，请重试。', 'error'); }
    finally { nativeChip.disabled = false; nativeChip.textContent = '另开原生'; }
  });
  speedChip.type = 'button';
  speedChip.className = 'composer-chip composer-speed';
  speedChip.addEventListener('click',event=>{
    event.stopPropagation(); void modelUi.showSpeedPicker(speedChip,sessionId);
  });
  // Shared remaining percentage + usage ring, using the existing contextPct source.
  const contextBudget = require('./composer-context').createComposerContext(document);
  // CodeAgent Credit 轻量状态胶囊：有读数时展示余量与忙闲状态，无读数或离线时静默隐藏。
  const codeagentCreditBadge = require('./codeagent-credit-status').createCodeAgentCreditBadge({
    document,
    onClick: (summary) => {
      if (window.codeagentQuotaBar && typeof window.codeagentQuotaBar.openUsage === 'function') {
        void window.codeagentQuotaBar.openUsage(summary.accountKey || 'personal', summary.accountLabel || '个人账号');
      }
    },
  });

  const sendHint = document.createElement('span');
  sendHint.className = 'composer-hint';
  { const keys = require('./composer-enter-key'); keys.paintHint(sendHint, keys.readMode(localStorage)); }
  sendHint.hidden = true;

  const stopBtn = document.createElement('button');
  stopBtn.className = 'floating-input-stop';
  stopBtn.title = '中断当前 AI';
  stopBtn.setAttribute('aria-label', '中断当前 AI');
  stopBtn.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';
  stopBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    // While a quota wait is armed nothing is running, so the stop button means
    // "don't continue on your own" (see buildComposerStatusModel's stopIntent).
    if (stopBtn.dataset.intent === 'quota-cancel') {
      const result = await ipcRenderer.invoke('claude-native:quota-cancel', { sessionId }).catch(error => ({ ok: false, message: error.message }));
      if (!result?.ok && result?.error !== 'no-wait') showToast('取消自动继续失败：' + (result?.message || '未确认'), 'error');
      inputBox.focus();
      return;
    }
    if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') {
      await interruptNativeClaudeSession(sessionId);
      inputBox.focus();
      return;
    }
    const stopTarget = sessions.get(sessionId);
    // opencode：停止走它自带服务的 /abort（终端里单按一次 Esc 停不下来），会话类 interrupt 里有兜底。
    if (stopTarget?.codeagentRunMode === 'serve' || /^opencode(?:-resume)?$/.test(String(stopTarget?.kind || ''))) {
      // 点下去立刻显示「正在停止…」，等服务端确认期间不能再点；确认中的秒数由会话操作区接着显示。
      const lite = stopTarget?.codeagentRunMode === 'serve';
      if (lite) { if (stopBtn.dataset.stopping === 'true') return; stopBtn.disabled = true; stopBtn.dataset.stopping = 'true'; stopBtn.title = '正在停止…'; }
      try {
        const result = await ipcRenderer.invoke('codex:native-action', { sessionId, action: 'interrupt' }).catch(error => ({ ok: false, message: error.message }));
        if (!result?.ok) showToast(result?.message || '停止失败', 'warning');
      } finally {
        if (lite) { stopBtn.disabled = false; delete stopBtn.dataset.stopping; stopBtn.title = '中断当前 AI'; }
      }
      focusAfterSend();
      return;
    }
    if (isCodeAgentKind(stopTarget?.kind) && stopTarget.agentRuntime === 'pty') {
      const rendererState = getSessionRuntimeTruth(stopTarget).state;
      if (rendererState !== RUNTIME_RUNNING) {
        void ipcRenderer.invoke?.('codeagent:stop-diagnostic', { sessionId, rendererState, branch: bar._codeagentInputRecovery ? 'existing' : 'direct' })?.catch(() => {});
        showToast('回答已结束', 'info'); return;
      }
      stopBtn.disabled = true; stopBtn.dataset.stopping = 'true'; stopBtn.dataset.rawLabel = '正在停止…'; stopBtn.textContent = '正在停止…';
      const stoppedCard = turnCardRenderer.latestUserCard(sessionId);
      try {
        const existed = !!bar._codeagentInputRecovery;
        let recovery = bar._codeagentInputRecovery;
        if (!recovery) {
          try { recovery = ensureCodeAgentInputRecovery(); }
          catch { /* A missing recovery controller must never swallow Stop. */ }
        }
        const diagnostic = { branch: existed ? 'existing' : recovery ? 'created' : 'direct', rendererState: RUNTIME_RUNNING };
        if (recovery) {
          const result = await recovery.stop(diagnostic);
          if (result?.ok && !result.notSent) turnCardRenderer.markUserStopped(sessionId, stoppedCard);
        }
        else {
          const result = await ipcRenderer.invoke('codeagent:input-stop', { sessionId, ...diagnostic });
          if (result?.ok && !result.notSent) turnCardRenderer.markUserStopped(sessionId, stoppedCard);
          if (result?.ok && result.cleared === false) showToast('终端输入框未能清空，请到终端确认后再发送', 'error', { sessionId });
          else showToast(result?.ok ? '已停止' : result?.message || '停止失败，请到终端确认', result?.ok ? 'info' : 'warning');
        }
      }
      catch { showToast('停止失败，请到终端确认', 'warning'); }
      finally { stopBtn.disabled = false; delete stopBtn.dataset.stopping; stopBtn.dataset.rawLabel = '停止'; stopBtn.textContent = '停止'; }
      return;
    }
    if (stopTarget?.agentRuntime === 'pty' && (isClaudeFamily(stopTarget.kind) || isCodexKind(stopTarget.kind) || require('../core/acp-profiles').isAcpKind(stopTarget.kind))) {
      // Ctrl+C 连点会让 CLI 退出；PTY Claude / Codex 用 Esc，只在运行时发一次（见 pty-interrupt.js）。
      require('./pty-interrupt').sendPtyAgentInterrupt(stopTarget, { state: getSessionRuntimeTruth(stopTarget).state,
        send: data => ipcRenderer.send('terminal-input', { sessionId, data, userStop: true }) });
      focusAfterSend();
      return;
    }
    ipcRenderer.send('terminal-input', { sessionId, data: '\x03', userStop: true });
    focusAfterSend();
  });

  const sendBtn = document.createElement('button');
  sendBtn.className = 'floating-input-send';
  sendBtn.title = require('./composer-enter-key').sendTitle(localStorage);
  sendBtn.setAttribute('aria-label', '发送');
  sendBtn.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 4l7 7h-4v9h-6v-9H5z"/></svg>';

  const railSpacer = document.createElement('span');
  railSpacer.className = 'composer-rail-spacer';
  const composerRail = document.createElement('div');
  composerRail.className = 'composer-rail';
  composerRail.append(
    modelChip, thinkingChip, speedChip,
    railSpacer, codeagentCreditBadge.element, contextBudget.element, sendHint, stopBtn, sendBtn,
  );

  const composerRow = document.createElement('div');
  composerRow.className = 'fi-composer-row';
  composerRow.append(inputBox);

  const composer = document.createElement('div');
  composer.className = 'composer';
  composer.dataset.state = 'ready';
  const secondaryActions = document.createElement('div');
  secondaryActions.className = 'composer-secondary-actions';
  secondaryActions.append(bridgeToolbar);
  const tuningControls = document.createElement('div');
  tuningControls.className = 'composer-tuning-controls';
  tuningControls.append(secondaryActions, composerAgentTag, modelChip, composerRouteTag);
  // 型号独立放进状态行，避免更换工具时被思考档、权限和来源挤出可视范围。
  statusRow.append(actualModelLabel);
  tuningControls.append(thinkingChip, taskChip, nativeChip, speedChip);
  const codeagentSkills = require('./composer-codeagent-skills').mountCodeAgentSkillPicker({
    document, window, input: inputBox, host: tuningControls, before: speedChip, sessionId,
    getSession: () => sessions.get(sessionId), ipcRenderer,
    readText: () => readContenteditablePlainText(inputBox), replaceText: text => replaceContenteditableText(inputBox, text),
    saveDraft: () => saveFloatingInputDraft(sessionId, inputBox),
    openModel: () => modelUi.showModelPicker(modelChip, sessionId), storage: localStorage, notify: showToast,
    submit: () => sendInput(),
  });
  bar._codeagentSkills = codeagentSkills;
  // 卡片改回终端重建输入框前开着的技能 / 「/」列表：新输入框挂好后原样打开（composer-codeagent-skills.js rememberOpenPicker）。
  const skillHandoff = codeagentSkills ? require('./composer-codeagent-skills').takeOpenPicker(sessionId) : null;
  if (skillHandoff) {
    let tries = 0;
    const reopenSkills = () => {
      if (activeSessionId !== sessionId) return;
      // 清爽视图里技能按钮可能收在「更多」里：按钮或输入框可见即可（列表会贴着输入框弹出）
      if (bar.isConnected && (codeagentSkills.button.getClientRects().length || inputBox.getClientRects().length)) codeagentSkills.reopen(skillHandoff);
      else if (++tries < 40) setTimeout(reopenSkills, 50);
    };
    setTimeout(reopenSkills, 0);
  }
  // Claude Code、Codex、DSH、pi 的「/」命令与技能选择框（CodeAgent 用上面那套，这里返回 null）。
  const slashPicker = require('./composer-slash-picker').mountSlashPicker({
    document, window, input: inputBox, anchor: composer, sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
    readText: () => readContenteditablePlainText(inputBox), replaceText: text => replaceContenteditableText(inputBox, text),
    saveDraft: () => saveFloatingInputDraft(sessionId, inputBox), storage: localStorage,
  });
  bar._slashPicker = slashPicker;
  // 「@队友」两级选择框（团队 tab v2）：标签块的文字就是发给 Agent 的完整标记，sendInput 发送前再按 data 属性写回一次。
  // 同一个弹框也列工作目录下的文件（#2225，队友在前、文件在后），文件标签块的文字是完整绝对路径。
  const matePicker = require('./composer-mate-picker').mountMatePicker({
    document, window, input: inputBox, anchor: composer, ipcRenderer, getSession: () => sessions.get(sessionId),
    saveDraft: () => saveFloatingInputDraft(sessionId, inputBox), isOtherOpen: () => !!(slashPicker?.isOpen() || codeagentSkills?.isOpen?.()),
  });
  inputBox._matePicker = matePicker;
  // 「权限」选择框（2026-12-07）：放在模型选择框旁边，会话进行中随时换档；能否切、怎么切见 core/session-permission-switch.js。
  const permissionChip = require('./composer-permission').mountPermissionChip({ composer, tuningControls, before: thinkingChip,
    sessionId, getSession: () => sessions.get(sessionId), ipcRenderer, storage: localStorage, notify: showToast,
    isMember: id => !!window.__teamUi?.memberInfo?.(id), invokeSwitch: request => switchSessionPermission(sessionId, request),
    newSession: mode => newSessionWithPermission(sessionId, mode) });
  bar._permissionChip = permissionChip;
  const claudeAccountChip = require('./composer-claude-account').mountClaudeAccountChip({
    document, tuningControls, sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
  });
  bar._paintClaudeAccount = () => claudeAccountChip.update();
  const codexAccountChip = codexAccountUi.mountCodexAccountChip({
    document, tuningControls, sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
    beforeSwitch: async () => {
      composerDraftDebouncer.flush(sessionId);
      if (inputBox.getClientRects().length) saveFloatingInputDraft(sessionId, inputBox, { immediate: true });
      await nativeDraftControllers.get(sessionId)?.flush();
    },
  });
  bar._paintCodexAccount = () => codexAccountChip.update();
  const antigravityAccountChip = document.createElement('span');
  antigravityAccountChip.className = 'composer-chip composer-antigravity-account';
  tuningControls.append(antigravityAccountChip);
  bar._paintAntigravityAccount = () => {
    const current = sessions.get(sessionId);
    antigravityAccountChip.hidden = !/^gemini(?:-resume)?$/.test(current?.kind || '') || !current.antigravityProfile;
    const label = current?.antigravityProfileLabel || current?.antigravityProfile || '';
    const antigravityRisk = accountRisk.describe('gemini', current?.antigravityProfile);
    antigravityAccountChip.textContent = '账号 · ' + label + accountRisk.chipSuffix('gemini', current?.antigravityProfile);
    antigravityAccountChip.dataset.accountRisk = antigravityRisk ? '1' : '';
    antigravityAccountChip.dataset.profileId = current?.antigravityProfile || '';
    antigravityAccountChip.setAttribute('aria-label', 'Antigravity 账号：' + label);
    antigravityAccountChip.title = antigravityRisk || '此会话使用的 Antigravity 账号';
  };
  bar._paintAntigravityAccount();
  composerRail.prepend(tuningControls);
  if (termContainer.closest('.terminal-panel') === terminalPanelEl) {
    composer.classList.add('has-backend-update-notice');
  }
  composer.append(statusRow, failDetail, infoNotesDetail, quickReplyRow, composerRow, composerRail);
  inputBox._nativeDraftController?.refreshNote();
  // 工具条放不下时按级别让位（先收「Enter 发送」提示，再收紧，最后换行），不出横向滚动条、不截字。
  // 级别变了让输入框高度偏好（composer-size，下方挂载）按新级别重算整栏高度；回调在下一帧才跑，那时它已挂好。
  bar._composerFit = require('./composer-fit').mountComposerFit({ window, composer, tuningControls, rail: composerRail, onChange: () => composerSize.apply() });
  const composerTools = require('./composer-tools-menu').mountComposerToolsMenu({composer, tuningControls, bridgeToolbar, attach: attachBtn});
  const composerScene = require('./composer-scene').mountComposerSceneChip({ composer, tuningControls, before: modelChip,
    sessionId, getSession: () => sessions.get(sessionId), ipcRenderer,
    onSwitch: (sceneId, { fresh }) => switchSessionScene(sessionId, sceneId, inputBox, { fresh }) });
  // 会话输入框工具条右侧：麦克风 + 整理 Prompt + 收起 + 发送 / 停止。整理的 Agent 入口不挂；
  // 展开大输入框也已从 composer-size 去掉（2026-12-06 用户要求）。群聊输入框仍挂语音与整理（meeting-room.js）。
  // 语音输入回到老位置（2026-12-09 用户要求「语音转写还是放在老位置（输入框下方）」）：只恢复麦克风这一个按钮。
  const voiceInput = require('./voice-input').attachVoiceInput({
    input: inputBox, rail: composerRail, getStatusHost: () => statusRow,
    getTarget: () => ({ id: sessionId, project: sessions.get(sessionId)?.cwd || '' }),
    isActive: () => (sessionSplit?.focusedId() || activeSessionId) === sessionId,
  });

  // 拖拽落区：拖进来的文件按绝对路径写进文本框。走的是粘贴文件那条
  // 多文件换行分隔，缩放附件的标签在发送时展开成副本路径。
  require('./file-attachments').bindFileAttachments({ document, target: composer, button: attachBtn,
    filePath: droppedFilePath, onError: error => showToast('添加附件失败：' + error.message, 'error'),
    onFiles: async paths => {
      const insert = require('./file-attachments').captureAttachmentTarget(inputBox, { document, window, atEnd: true });
      const items = await require('./file-attachments').prepareFilePaths(ipcRenderer, paths);
      if (!inputBox.isConnected) return;
      const current = readContenteditablePlainText(inputBox);
      insert(items, { chips: true, imageChips: true, prefix: current.trim() && !current.endsWith('\n') ? '\n' : '' });
      saveFloatingInputDraft(sessionId, inputBox);
      inputBox.dispatchEvent(new Event('input', { bubbles: true }));
    },
  });

  const contentStack = document.createElement('div');
  contentStack.className = 'fi-content-stack';
  const nativeControls = bar._claudeNativeControls = require('./claude-native-controls').createClaudeNativeControls({ sessionId, ipcRenderer,
    onHistory: () => pane.history ? pane.history() : loadSessionHistoryToOverlay(sessionId, { forceScrollBottom: true }),
    onRestoreDraft: record => {
      if ((record.content || []).some(block => block.type !== 'text')) throw new Error('本条含附件，请从历史核对附件后重新添加');
      if (readContenteditablePlainText(inputBox)) throw new Error('输入框已有草稿，请先保存或发送');
      replaceContenteditableText(inputBox, record.text);
      saveFloatingInputDraft(sessionId, inputBox); inputBox.focus();
    },
  });
  // PTY 会话等人操作时的一行小字：认出选择菜单就就地作答（主进程核对画面后按键），认不出才指去后台。
  const ptyAttention = require('./pty-attention-controls').createPtyAttentionControls({
    invoke: (channel, payload) => ipcRenderer.invoke(channel, payload),
    getSessionId: () => sessionId,
    writeTerminal: (sid, data) => {
      // 只有回车（真正作答）才清「等你操作」；方向键只是移动高亮，清了会让提示条闪掉（2026-11-27 审查）
      if (data === '\r') clearSessionWaitingState(sid);
      ipcRenderer.send('terminal-input', { sessionId: sid, data });
    },
    onOpenTerminal: () => {
      if (pane.openTerminal) pane.openTerminal();
      else void openMainBackstage(sessionId);
    },
  });
  contentStack.append(nativeControls.element, ptyAttention.element, composer);
  bar.append(contentStack);
  bar.classList.add('visible');
  // 整理 Prompt（2026-12-09 用户要求加回，12-06 曾去掉）：图标按钮排在收起、发送前，和收起按钮同尺寸；
  // 后端接口 prompt:polish 一直在。「⚙ 选 Agent」入口不挂在会话输入框上（设置页「功能使用的 Agent」照旧可改）。
  const promptPolish = require('./prompt-polish').attachPromptPolish({
    input: inputBox, rail: composerRail, before: sendBtn, ipcRenderer,
    getTarget: () => ({ id: sessionId }),
    isActive: () => (sessionSplit?.focusedId() || activeSessionId) === sessionId && inputBox.getClientRects().length > 0,
    writeText: text => {
      restoreComposerText(sessionId, inputBox, text);
      saveFloatingInputDraft(sessionId, inputBox);
      placeCaretAtContenteditableEnd(inputBox);
    },
  });
  // 收起输入框（2026-12-07 用户要求恢复）：收起是全局偏好，切会话、新建会话、重启 Hub 都保持；
  // 别处往输入框里写字（引用、回复、继续）时只把这个输入框临时展开。语音、整理 Prompt、大输入框不恢复。
  const composerCollapse = require('./composer-collapse').mountComposerCollapse({ document, window, host: bar, before: sendBtn, input: inputBox,
    storage: localStorage, persistKey: require('./composer-collapse').SESSION_COMPOSER_KEY, revealOnInput: true,
    onResize: () => {
      if (!bar.classList.contains('composer-is-collapsed') && !bar.classList.contains('geometry-locked')) lockFloatingInputBarGeometry(bar);
      composerSize.apply(); refitActiveTerminalFromPreview(); sessionSplit?.secondary()?.resize();
    } });
  bar._composerCollapse = composerCollapse;
  window.__paperLayout?.composerTools(composerRail, sendBtn, () => {
    bar.classList.remove('geometry-locked');
    composerSize.apply();
    lockFloatingInputBarGeometry(bar);
    refitActiveTerminalFromPreview();
    sessionSplit?.secondary()?.resize();
  });
  // 收起后输入框旁那几样（哪个 Agent、模型、号）也看不到了，在「展开输入框」左边留一行；文字由 paintComposerRoutes 填。
  const collapsedInfo = document.createElement('span');
  collapsedInfo.className = 'composer-collapsed-info';
  collapsedInfo.dataset.sessionId = sessionId;
  bar.querySelector('.composer-expand')?.before(collapsedInfo);

  // composer 上所有随会话状态变化的东西都在这里画完一遍：状态行、快捷答复、
  // 底栏三个 chip、预算环、发送/停止。updateFloatingBarState 与每秒一次的
  // ticker 都调它，所以「工作中 · 38s」这类计时文案不需要各自再算一遍。
  let composerClockSignature=null;
  // 输入栏与对话流共用一处优先级。未发的原文和需要手动核对的记录只折起，不代为处理。
  function syncComposerWarnings(failure) {
    const alertVisible = [codexControls.element, nativeControls.element].some(el => !el.hidden &&
      el.querySelector('.native-strip.is-warn:not([hidden]):not(form), .native-strip.is-error:not([hidden])'));
    paintFailNotice(alertVisible ? null : failure);
    const blocked = alertVisible || !noticeClose.hidden || !!failure;
    bar._resendStrip.setBlocked(blocked);
  }
  bar.addEventListener('click', e => {
    if (e.target.closest?.('.native-strip-x,.native-notice-dismiss,.composer-resend-close,.composer-status-action')) {
      setTimeout(() => { if (bar.isConnected) syncComposerWarnings(currentFailure); }, 0);
    }
  }, true);
  let currentFailure = null;
  function paintComposer(session, now = Date.now(), clockOnly = false) {
    if (!session) return;

    const runtime = deriveSessionRuntimeStatus(session, {
      now,
      isRunning: isSessionCardWorking(session),
    });
    const status = buildComposerStatusModel(session, {
      now,
      runtime,
      liveQuestion: detectComposerLiveQuestion(session, runtime),
      showFailNotice: require('./fail-notice-pref').failNoticeEnabled(),
    });
    if (composer.dataset.state !== status.state) composer.dataset.state = status.state;
    currentFailure = status.failure || null;
    // 状态行使用当前会话的交接进度和静默判断。
    // 非结构化会话 channel.channel 为空，文字、动作、配色与原来完全一样。
    const channel = channelUi.statusFor(session, { now, runtime });
    const inBackstage = pane.isCard ? !pane.isCard() : (sessionId === activeSessionId && currentView === 'pty');
    // 唤醒进行中 / 唤醒失败、/compact 压缩中：状态行就写这一句（2026-12-07 起不再另浮唤醒条和压缩浮层）。
    const wakeLine = wakeSurface.lineFor(session.id);
    const compactSince = compactingSessions.get(session.id);
    const compactLine = !wakeLine && compactSince && now - compactSince < 600000
      ? `正在压缩上下文 · 已用 ${Math.max(0, Math.round((now - compactSince) / 1000))} 秒` : '';
    const gatewayQueue = !wakeLine && !compactLine ? companyRouteView.routeInfo(session)?.queue || '' : '';
    const statusLine = wakeLine ? wakeLine.text : compactLine || gatewayQueue
      || require('./channel-status').composeStatusText(channel, status.text, { inBackstage });
    const wakeState = wakeLine ? (wakeLine.failed ? 'failed' : 'busy') : compactLine ? 'busy' : '';
    if ((composer.dataset.wake || '') !== wakeState) { if (wakeState) composer.dataset.wake = wakeState; else delete composer.dataset.wake; }
    if (statusText.textContent !== statusLine) statusText.textContent = statusLine;
    // 唤醒失败的处理办法常在末尾。按原文更新提示，避免翻译后的状态行每秒重画时收掉悬停卡。
    const nextTip = wakeLine?.failed ? statusLine : '';
    if (wakeErrorTip !== nextTip) {
      if (statusText.hasAttribute('data-hub-tip')) document.__hubTooltip?.hide();
      wakeErrorTip = nextTip;
      if (wakeErrorTip) statusText.title = wakeErrorTip;
      else statusText.removeAttribute('title');
    }
    if ((composer.dataset.channel || '') !== (channel.channel || '')) composer.dataset.channel = channel.channel || '';
    if ((composer.dataset.channelTone || '') !== (channel.tone || '')) composer.dataset.channelTone = channel.tone || '';
    if (channel.composerHint) {
      if (inputBox.dataset.channelHint !== '1') {
        inputBox.dataset.channelBasePlaceholder = inputBox.getAttribute('data-placeholder') || '';
        inputBox.dataset.channelHint = '1';
      }
      if (inputBox.getAttribute('data-placeholder') !== channel.composerHint) inputBox.setAttribute('data-placeholder', channel.composerHint);
    } else if (inputBox.dataset.channelHint === '1') {
      inputBox.setAttribute('data-placeholder', inputBox.dataset.channelBasePlaceholder || '');
      delete inputBox.dataset.channelHint;
      delete inputBox.dataset.channelBasePlaceholder;
    }
    const channelAction = require('./channel-status').channelStatusAction(channel, { inBackstage });
    let statusActionModel = channelAction && (channel.deferred || channel.openFailed || !status.action) ? channelAction : status.action;
    // 唤醒中 / 唤醒失败：状态行只给「重试」（失败时），其他动作等唤醒完再出现。
    if (wakeLine) statusActionModel = wakeLine.failed && wakeLine.canRetry
      ? { kind: 'wake-retry', label: wakeLine.retrying ? '重试中…' : '重试', disabled: wakeLine.retrying } : null;
    const localHealth = ['codex-app-server','claude-stream-json'].includes(session.runtimeBackend)
      && ['starting','running'].includes(session.nativeRuntime?.state)
      ? require('./hub-feedback-health').healthText(now) : '';
    // hook 部署失败时状态只能靠落盘记录和屏幕，必须让用户看见，而不是静默降级。
    const hookWarning = session.hookIntegrationWarning ? '会话状态同步未准备好，运行中／完成的提示可能不准。请先打开终端查看实际状态；方便时保存工作并重新打开该会话。原因：' + session.hookIntegrationWarning : '';
    // 写作成员没能用上写作专用配置时同样要让人看见（core/session-manager.js 的写作目录准备）
    const writingWarning = session.writingContextWarning ? (/^scene-/.test(session.purpose || '') ? '场景降级：' : '写作上下文降级：') + session.writingContextWarning : '';
    const userContextWarning = session.userContextWarning || '';
    // 后台任务不在工具行里滚动，只靠 job/registered → job/settled 这对事件说明
    // 「现在还有活没干完」。没有这条，长命令期间的状态行只在走秒，看着像卡住。
    const runningJobs = Array.isArray(session.backgroundJobs?.running) ? session.backgroundJobs.running : [];
    const jobsText = runningJobs.length
      ? `后台 ${runningJobs.length} 个：${runningJobs.map(job => job.label || job.kind || '任务').join('、')}`
      : '';
    // 原生面板里不需要用户决定的状态句（正在停止、尚未开始、配置报错……）与 CodeAgent-Lite 的「最近一步」放这里（2026-12-07），短句显示、完整内容进悬停。
    let nativeNotice = require('./channel-status').nativeStatusNotice(session, { now });
    const native = session.nativeRuntime;
    const key = nativeNotice?.tone === 'warn' ? JSON.stringify([native?.epoch, native?.turnId, native?.submission?.id, nativeNotice.text]) : '';
    if (!key) dismissedNotice = '';
    const blockingError = session.nativeActionError && session.nativeActionErrorKind !== 'dsh-tool-connection';
    if (key && (key === dismissedNotice || status.failure || native?.submission?.status === 'unknown' || blockingError)) nativeNotice = null;
    noticeClose.hidden = !nativeNotice || !key || !!wakeLine;
    if (noticeClose.dataset.key !== key) noticeClose.dataset.key = key;
    const nativeNoticeText = nativeNotice ? require('./channel-status').shortReason(nativeNotice.text) : '';
    const liteStepText = require('./channel-status').liteStepNotice(session, { now });
    const backgroundBusy = require('./session-background-tasks').isBackgroundPurpose(session.purpose) && isSessionCardWorking(session);
    const editable = backgroundBusy ? 'false' : 'true';
    if (inputBox.contentEditable !== editable) inputBox.contentEditable = editable;
    // 终端按键刚被拦下：原因作为灰字放在状态行最前，恢复可输入或一阵子没再被拦后自动消失。
    const inputDroppedNote = session.channelPrimary === 'structured'
      ? inputDroppedNotes.textFor(session.id, { writable: channelTerminalWritable(session.id), at: now, visible: sessionShownNow(session.id) }) : '';
    const detailText = [inputDroppedNote, nativeNoticeText, liteStepText, backgroundBusy ? require('./session-background-tasks').BUSY_NOTICE : '', localHealth, require('../core/session-warning').warningText(status.detail), jobsText, hookWarning || writingWarning || userContextWarning ? '部分功能降级 ⓘ' : '', require('../core/notice-gate').switchStatusVisible(session.claudeSwitchStatus) ? session.claudeSwitchStatus.message : ''].filter(Boolean).join(' · ');
    const detail = detailText && !wakeLine ? `· ${detailText}` : '';
    if (statusDetail.textContent !== detail) statusDetail.textContent = detail;
    const detailTitle = nativeNotice && nativeNoticeText !== nativeNotice.text ? nativeNotice.text : '';
    if ((statusDetail.title || '') !== detailTitle) statusDetail.title = detailTitle;
    statusDetail.hidden = !detail;
    if (statusActionModel) {
      statusAction.hidden = false;
      if (statusActionModel.kind === 'wake-retry') statusAction.disabled = !!statusActionModel.disabled;
      else if (statusAction.dataset.actionKind === 'wake-retry') statusAction.disabled = false;
      if (statusAction.textContent !== statusActionModel.label) statusAction.textContent = statusActionModel.label;
      statusAction.dataset.actionKind = statusActionModel.kind;
      statusAction.dataset.to = statusActionModel.to || '';
    } else {
      statusAction.hidden = true;
      statusAction.dataset.actionKind = '';
    }
    // 降级说明不常驻（2026-11-24 提示大清理）：状态行只留「部分功能降级 ⓘ」几个字，完整原因悬停看。
    // 按键被拦的灰字也拼进悬停：窄窗口状态行被截断时，悬停仍能看到全文。
    const statusTitle = [inputDroppedNote, channel.title, status.runtime.title, status.retryNote, hookWarning, writingWarning, userContextWarning].filter(Boolean).join('\n');
    if (statusRow.title !== statusTitle) statusRow.title = statusTitle;
    ptyAttention.update(session, runtime);
    require('./session-info-notes').paintInfoNotesButton(infoNotesBtn, sessionId);
    if (infoNotesBtn.hidden && !infoNotesDetail.hidden) infoNotesDetail.hidden = true;
    // 详情展开着时来了新说明：列表跟着刷新。
    require('./session-info-notes').refreshInfoNotesDetail(document, infoNotesDetail, sessionId);

    // Keep the exact second-level status/question/connection checks. A clock
    // tick does not need to repaint model/effort/speed/draft controls. Any
    // structural status change falls through to the complete existing paint.
    const signature=JSON.stringify([status.state,status.canStop,status.stopIntent,status.action,status.quickReplies,
      runtime.state,runtime.source,runtime.confidence,runtime.connection,runtime.turnId,runtime.epoch,
      session.nativeRuntime?.cancellation?.status, currentFailure?.key]);
    if(clockOnly&&signature===composerClockSignature)return;
    composerClockSignature=signature;
    paintNativePromptReceipts(sessionId);
    attachNativeDraft(sessionId, inputBox);
    codexControls.update(session);
    nativeControls.update(session);
    if (native?.submission?.status === 'unknown') bar._resendStrip.clearIfSubmission(native.submission.id);
    syncComposerWarnings(currentFailure);

    const replySignature = status.quickReplies.join('');
    if (quickReplyRow.dataset.signature !== replySignature) {
      quickReplyRow.dataset.signature = replySignature;
      quickReplyRow.replaceChildren();
      for (const reply of status.quickReplies) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'composer-quick-reply';
        chip.dataset.reply = reply;
        chip.textContent = reply;
        quickReplyRow.appendChild(chip);
      }
    }
    quickReplyRow.hidden = status.quickReplies.length === 0;

    // 停止键沿用既有的中断按钮，判据也沿用既有那条：PTY 字节活动不足以
    // 给一个 AI 会话亮出破坏性的 Ctrl+C，必须有权威/强/语义证据。
    // A quota wait is not a running turn, so composerStopAllowed (which demands
    // authoritative evidence of work in flight) must not gate cancelling it.
    const quotaCancel = status.stopIntent === 'quota-cancel' && status.canStop;
    const codeagentStop = require('./composer-codeagent-input').codeAgentCanStop(session, getSessionRuntimeTruth(session).state);
    const canStop = isCodeAgentKind(session?.kind) && session.codeagentRunMode !== 'serve' ? codeagentStop : quotaCancel || (status.canStop && (status.startCancel === true || composerStopAllowed(session, status.runtime)));
    stopBtn.classList.toggle('codeagent-stop', isCodeAgentKind(session?.kind));
    // 下面几处每秒随时钟重画：值变了才写，免得每秒触发工具条让位的重测和重排（比较记下的中文原文，英文界面 textContent 已被翻译）。
    if (isCodeAgentKind(session?.kind) && !stopBtn.dataset.stopping && stopBtn.dataset.rawLabel !== '停止') { stopBtn.dataset.rawLabel = '停止'; stopBtn.textContent = '停止'; }
    stopBtn.classList.toggle('visible', canStop);
    stopBtn.dataset.intent = quotaCancel ? 'quota-cancel' : 'interrupt';
    stopBtn.title = quotaCancel ? '取消额度恢复后自动继续' : codeagentStop ? '停止 CodeAgent 并取回提示词' : '中断当前 AI';
    stopBtn.setAttribute('aria-label', stopBtn.title);
    stopBtn.disabled = !!stopBtn.dataset.stopping || (!quotaCancel && session.nativeRuntime?.cancellation?.status === 'pending');
    sendBtn.hidden = false;
    sendBtn.title = canStop && session.runtimeBackend === 'acp'
      ? '加入待发送队列 · 当前轮结束后发送'
      : canStop ? `补充消息 (${require('./composer-enter-key').sendKeyName(localStorage)}) · 工作中也可发送` : require('./composer-enter-key').sendTitle(localStorage);
    sendBtn.setAttribute('aria-label', canStop ? '补充消息' : '发送');

    const rail = buildComposerRailModel(session, {
      supportedEfforts: composerSupportedEfforts(session),
    });
    const webRoute = require('../core/chatgpt-web-models').chatgptWebRoute(session?.currentModel?.id);
    if (modelChip.hidden !== !rail.model.visible) modelChip.hidden = !rail.model.visible;
    const actualStatus = require('../core/session-actual-model').actualModelStatus(session);
    // 换模型只改了设置文件时，原因放悬停说明（ⓘ），状态行只写一句（2026-11-29 三层轻提示）。
    const actualHint = require('../core/session-actual-model').actualModelHint(session);
    if (actualModelLabel.hidden !== !actualStatus) actualModelLabel.hidden = !actualStatus;
    if (actualModelLabel.dataset.rawLabel !== actualStatus + actualHint) {
      actualModelLabel.dataset.rawLabel = actualStatus + actualHint;
      actualModelLabel.textContent = actualHint ? `${actualStatus} ⓘ` : actualStatus;
      actualModelLabel.title = actualHint ? `${actualStatus}\n原因：${actualHint}` : actualStatus;
    }
    if (rail.model.visible) {
      const label = rail.model.pending
        ? `${rail.model.label} → ${rail.model.pending}`
        : webRoute ? webRoute.label.replace('ChatGPT ·', 'ChatGPT Web ·')
          : session?.modelSwitchUnverified ? `${rail.model.label}（待核对）` : rail.model.label;
      if (modelChipLabel.textContent !== label) modelChipLabel.textContent = label;
      modelChip.classList.toggle('switching', !!rail.model.pending);
      modelChip.title = webRoute
        ? '通过 ChatGPT 网页回答，本地 Codex 执行工具。点击调整网页档位或打开专用设置。'
        : `${rail.model.id || rail.model.label}${session?.codeagentPoolAccount ? ` · 号池账号 ${session.codeagentPoolLabel || ''}` : ''}${actualStatus ? ` · ${actualStatus}` : ''} — 点击切换模型`;
      modelChip.disabled = false;
      const logoClass = `composer-model-logo ${modelClass(rail.model.id || require('../core/codeagent-models').iconModelId(session))}`.trim();
      if (modelChipLogo.className !== logoClass) modelChipLogo.className = logoClass;
      const initial = (rail.model.label || '?').trim().charAt(0).toUpperCase();
      if (modelChipLogo.textContent !== initial) modelChipLogo.textContent = initial;
    }

    if (thinkingChip.hidden !== !rail.thinking.visible) thinkingChip.hidden = !rail.thinking.visible;
    if (rail.thinking.visible) {
      // 比较记下的中文原文而不是 textContent：英文模式下 textContent 已被翻译层换成英文（2026-11-20 i18n）
      const thinkingLabelText = '推理 · ' + require('./ui-labels').effortLabel(rail.thinking.label);
      if (thinkingChipLabel.dataset.rawLabel !== thinkingLabelText) {
        thinkingChipLabel.dataset.rawLabel = thinkingLabelText;
        thinkingChipLabel.textContent = thinkingLabelText;
      }
      thinkingChip.dataset.interactive = rail.thinking.interactive || webRoute ? '1' : '0';
      thinkingChipCaret.hidden = !(rail.thinking.interactive || webRoute);
      thinkingChip.classList.toggle('is-static', !(rail.thinking.interactive || webRoute));
      thinkingChip.title = webRoute ? '思考强度随网页档位变化；点击选择 Medium、High、Pro 等档位，下一轮生效。' : rail.thinking.interactive
        ? `思考档 ${rail.thinking.label} · 可选 ${rail.thinking.options.join(' / ')}（与模型在同一面板里选）`
        : `思考档 ${rail.thinking.label} · 该 CLI 不支持会话内改档`;
      thinkingChip.disabled = false;
    }

    const speed = speedControl(session,window.WorkspaceController?.codexModelTuning(session?.currentModel?.id));
    const currentTask = !webRoute ? require('../core/task-mode').composerModeFor(session) : '';
    const hideNative = !!webRoute || !canOpenNative(session);
    if (nativeChip.hidden !== hideNative) nativeChip.hidden = hideNative;
    if (taskChip.hidden !== !currentTask) taskChip.hidden = !currentTask;
    if (currentTask && taskChip.dataset.mode !== currentTask) {
      taskChip.dataset.mode = currentTask;
      taskChip.textContent = '任务 · ' + (currentTask === 'lean' ? '精简' : '标准');
      taskChip.title = '点击切换到' + (currentTask === 'lean' ? '标准' : '精简') + '模式，下次发送生效';
    }
    const speedHidden = !!webRoute || !speed.visible;
    if (speedChip.hidden !== speedHidden) speedChip.hidden = speedHidden;
    // 值变了才写：这里每秒随时钟重画一次，照写会让工具条让位逻辑每秒重测（比较记下的中文原文，英文界面 textContent 已被翻译）。
    const speedText = '速度 · ' + speed.label;
    if (speedChip.dataset.rawLabel !== speedText) { speedChip.dataset.rawLabel = speedText; speedChip.textContent = speedText; }
    speedChip.setAttribute('aria-label',`速度：${speed.label}`);
    speedChip.setAttribute('aria-pressed',String(speed.tier === 'fast'));
    speedChip.title = speed.reason || '选择标准 / 快速；快速会增加用量或费用';
    claudeAccountChip.update();
    bar._paintAntigravityAccount();
    codexAccountChip.update();
    permissionChip.update();
    if (sessionId === (sessionSplit?.focusedId() || activeSessionId)) turnSpeedDisplay.paint();

    contextBudget.update(rail.context);
    codeagentCreditBadge.update(require('./codeagent-credit-status').resolveSessionCreditSummary(session, {
      usageFor: key => window.codeagentQuotaBar?.usageFor?.(key) || null,
      readings: window.codeagentQuotaBar?.readings?.() || null,
      now: now || Date.now(),
    }));

    sendBtn.disabled = false;
    const hintHidden = canStop || !contenteditableHasText(inputBox);
    if (sendHint.hidden !== hintHidden) sendHint.hidden = hintHidden;
  }
  bar._paintComposer = paintComposer;
  bar._paintComposerClock = (session,now) => paintComposer(session,now,true);
  paintComposer(sessions.get(sessionId));
  let prepareRequested = false;
  inputBox.addEventListener('input', () => {
    composerKeys.syncEmptyLine(inputBox);
    const current = sessions.get(sessionId);
    if (!prepareRequested && current?.codeagentRunMode === 'serve' &&
        current.nativeRuntime?.connection === 'unstarted' && contenteditableHasText(inputBox)) {
      prepareRequested = true;
      ipcRenderer.send('codeagent:prepare-on-input', sessionId);
    }
    const hintHidden = stopBtn.classList.contains('visible') || !contenteditableHasText(inputBox);
    if (sendHint.hidden !== hintHidden) sendHint.hidden = hintHidden;
  });

  const panel = termContainer.closest('.terminal-panel');
  if (panel) panel.appendChild(bar);
  else termContainer.appendChild(bar);
  // 切回来 / 重挂输入栏时，这个会话还有排队的那条：把底栏灰字重新画上。
  if (_deferredSendQueue?.has(sessionId)) _deferredSendQueue.attach(sessionId);

  // The external composer is not part of the CLI terminal. Lock its flex
  // footprint at the collapsed height, then let multiline/preset content grow
  // upward as a visual overlay. Otherwise every draft line changes xterm rows,
  // sends ConPTY resize, and makes full-screen CLIs clear/repaint from row 1.
  lockFloatingInputBarGeometry(bar);

  // 卡片层（.msg-overlay）是 absolute + z-index:50 + 不透明底色，靠 top/bottom 给
  // header 和输入栏让位。这两个值以前写死 43px/60px，而输入栏随任务预设 chips、
  // 预设预览、输入框增高能长到 220px —— 超出 60px 的部分就被卡片层盖住且点不到，
  // 用户看到的就是"卡片视图下输入框只剩两行"。这里把实测高度写回 CSS 变量。
  // 顶边拖拽调高输入框：输入框固定高度、内部滚动，这是唯一的调高入口，所以保留。
  const composerSize = require('./composer-size').mountComposerSize({ document, window, storage: localStorage, host: bar, input: inputBox });
  const chromeObserver = observeTerminalPanelChrome(panel, bar);

  // paste-sensitive TUI（claude/gemini/codex 等 9 家 AI CLI）会把紧贴到达的字符
  //   当成 paste 事件 — 紧贴的 \r 被当作 paste 内容吞掉，消息卡在输入框不提交
  //   （2026-05-10 用户反馈：按 Enter 后内容进了 shell 输入框但不发送）。
  //   bracketed paste 的写入、settle 与提交确认现在全在主进程
  //   （main/ipc/prompt-submit-handlers.js → core/group-chat-watcher.sendToPty），
  //   与群聊派发同一条实现；渲染进程只负责清 UI 和展示"没提交"这件事。

  // overrideText：重发条直接发某条原文（rsi-q 返工）。不读、不清输入框，用户正在写的新草稿原样保留。
  // 发送遇上暂时状态时排队（renderer/composer-deferred-send.js）：每会话最多一条，排上了才清输入框；
  //   排不上（已有一条在排队）就把原文留在 / 放回输入框并说一句，一条都不丢。
  const answeringBusy = current => ['starting', 'running', 'waiting'].includes(getSessionRuntimeTruth(current).state);
  const transientBusy = current => current?.nativeRuntime?.cancellation?.status === 'pending';
  // skill：选中的技能标签随这条一起排队，自动发和放回输入框时都带上（审查 r2 P2）。
  function deferSend(text, reason, isBlocked, { mode = 'message', clearBox = false, inputCleared = false, skill = null, attempt = null } = {}) {
    const queued = deferredSendQueue().enqueue({ sessionId, text, reason, isBlocked, skill, attempt,
      needsComposer: mode === 'terminal-command',
      fire: entry => fireDeferredSend(sessionId, text, mode, skill, entry?.reason, entry?.attempt) });
    if (queued.ok) {
      if (clearBox && !queued.returned) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
      return true;
    }
    if (queued.code === 'stale-attempt') return false;
    if (inputCleared) restoreDeferredText(sessionId, text, 'already-queued', skill);
    showToast(queued.message, 'info', { sessionId });
    return false;
  }
  // opts.fromQueue：排队的这条到点自动发（renderer/composer-deferred-send.js）——不抢焦点、不重复进历史。
  function sendInput(overrideText, opts = {}) {
    inputBox._matePicker?.close();
    const override = typeof overrideText === 'string' && overrideText.trim() ? overrideText : null;
    const fromQueue = opts?.fromQueue === true;
    const queueAttempt = fromQueue ? opts.queueAttempt : null;
    { const current = sessions.get(sessionId);
      if (require('./session-background-tasks').isBackgroundPurpose(current?.purpose) && isSessionCardWorking(current)) {
        // 排队的那条到点时会话刚好进了后台任务：不干等 5 分钟兜底，当场收尾、原文放回（审查 r4 P2）。
        if (fromQueue && deferredSendQueue().settle(sessionId, queueAttempt)) restoreDeferredText(sessionId, override, 'failed', opts?.skill || null);
        showToast(require('./session-background-tasks').BUSY_NOTICE, 'info'); return;
      } }
    const skillComposer = require('./composer-codeagent-skills');
    // 「@队友」标签块按 data 属性写回完整标记【@队友 编号 …】，下面读输入框文字时原位带出。
    if (!override) require('./composer-mate-picker').expandMateChips(inputBox);
    const userText = override ?? skillComposer.skillPrompt(inputBox, readContenteditablePlainText(inputBox), sessions.get(sessionId));
    // 排队自动发的那条带着排队时选中的技能（opts.skill）；重发条的 override 不带技能，照旧。
    const submittedSkill = override ? (opts?.skill || null) : skillComposer.selectedSkill(inputBox);
    const skillAccount = { kind: sessions.get(sessionId)?.kind, codeagentPoolAccount: sessions.get(sessionId)?.codeagentPoolAccount };
    if (!userText || !userText.trim()) return;
    if (!override && !skillComposer.selectedSkill(inputBox)
        && (skillComposer.isSkillsMenuCommand(sessions.get(sessionId), userText) || bar._codeagentSkills?.isCommand(userText))
        // CodeAgent-Lite：/compact /context /help /undo 等交给主进程分流（core/codeagent-lite-commands.js），旧菜单只管 /skills 与 /model。
        && require('../core/codeagent-lite-commands').legacyMenuAllowed(sessions.get(sessionId), userText)) {
      const command = '/' + (bar._codeagentSkills?.isCommand(userText) || userText.trim().split(/\s/)[0].slice(1)).toLowerCase();
      void openCodeAgentSkillsMenu(sessionId, { ...pane, composer: bar }, command === '/skills' || command === '/model' ? command : userText).then(result => {
        // 回答还在跑时的终端命令（S11）：排队到这一轮结束后自动在终端执行。
        if (result?.deferred) { deferSend(userText, result.deferred, answeringBusy, { mode: 'terminal-command', clearBox: readContenteditablePlainText(inputBox) === userText }); return; }
        if (result?.ok && readContenteditablePlainText(inputBox) === userText) { replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId); }
      });
      return;
    }
    // 技能晚装提示只在选技能时提醒一次，技能标签上常驻黄边和悬停说明；发送时不再每次弹（2026-12-04 提示盘点 S10）。
    // ACP 会话里的图片路径不在发送前拦（2026-12-04）：模型不读图或超上限时主进程只是不附带图片，原文照常发出（core/acp-attachments.js planImages）。
    // 结构化会话（只对 channelPrimary=structured）的斜杠命令先分流（core/slash-command-route.js）：
    // 卡片里办（选择框、命令清单、改权限档、没有的命令、拦下的命令）/ 交给引擎 / 需要真实终端（插「需要终端」卡，原文留在输入框）。
    // 多行输入不分流，照旧交给引擎。
    const structuredSession = sessions.get(sessionId);
    const slashBypass = inputBox._slashBypassText != null && inputBox._slashBypassText === userText;
    inputBox._slashBypassText = null;
    inputBox._liteRetryText = null;
    const structuredSlash = !override && !slashBypass && structuredSession?.channelPrimary === 'structured'
      && channelUi.statusFor(structuredSession).channel === 'structured' && !userText.includes('\n')
      ? require('../core/slash-command-route').routeSlash({ kind: structuredSession.kind, text: userText,
        engineCommands: structuredSession.nativeRuntime?.capabilities?.commands || [] })
      : null;
    // 「/model 模型名」：写入前核对模型名在本会话可选清单里（真机 A16），不在清单里就不发，打开选择框让用户选。
    // 清单外的名字不直接拦：第一次 Enter 说明并打开选择框，原文留着；同一句再按一次 Enter 就仍要切换（二次确认，窄审 P1）。
    // 以「/」开头等不像模型名的参数由 routeSlash 与主进程硬拦，不走这里。
    const modelConfirmed = inputBox._modelConfirmText != null && inputBox._modelConfirmText === userText;
    inputBox._modelConfirmText = null;
    if (!modelConfirmed && structuredSlash?.action === 'engine' && structuredSlash.family === 'claude' && structuredSlash.name === 'model' && structuredSlash.args) {
      const check = modelUi.checkModelChoice(sessionId, structuredSlash.args);
      // 按显示名命中（如「Opus 5」）：发给引擎的是这一项的 id，不是显示名（窄审 P1）。
      if (check.ok && check.option?.id && String(check.option.id) !== structuredSlash.args) structuredSlash.send = '/model ' + check.option.id;
      if (!check.ok) {
        inputBox._modelConfirmText = userText;
        Object.assign(structuredSlash, { action: 'blocked', badModel: true, confirmable: true,
          reason: (check.reason === 'unavailable' ? `模型「${structuredSlash.args}」这个号暂时用不了`
            : `模型「${structuredSlash.args}」不在本会话的模型清单里`) + '。可在打开的选择框里选；确定要用这个名字，再按一次 Enter 仍要切换' });
      }
    }
    if (structuredSlash && structuredSlash.action !== 'engine') {
      // 办完的（选择框、清单、改权限档）清输入框、进历史；没执行的（没有、被拦、要终端）原文留着。
      const done = ['picker', 'help', 'set-mode'].includes(structuredSlash.action);
      if (structuredSlash.action === 'unknown') inputBox._slashBypassText = userText;
      if (done) {
        if (inputHistory) { inputHistory.push(sessionId, userText); historyCursor.reset(); }
        replaceContenteditableText(inputBox, ''); clearFloatingInputDraft(sessionId);
      }
      ++commandFeedbackSequence;
      commandFeedback.clear();
      if (structuredSlash.action === 'terminal') {
        // 对话流里的「需要终端」卡已经说清楚并带「打开真实终端」，这里不再另弹一条命令结果。
        channelUi.store.markNeedsTerminal(sessionId, structuredSlash.raw);
        return;
      }
      void runStructuredSlash(structuredSlash);
      return;
    }
    // 再按一次 Enter 当普通话发：原文不改（不夹零宽字符，引擎、卡片、历史里都是原样），只带 literal 标记，
    // 由主进程按普通消息送达、不当斜杠命令执行。
    const text = !slashBypass && structuredSlash?.send && structuredSlash.send !== userText.trim() ? structuredSlash.send : userText;
    // Every native backend answers slash commands on its own command channel.
    const nativeCommand = !slashBypass && isNativeAgent(sessions.get(sessionId)) && text.trimStart().startsWith('/');
    // DSH 在卡片里直接显示计划与确认按钮，通用命令浮层会挡住按钮。
    const dshPlanCommand = nativeCommand && /^deepseek-acp(?:-resume)?$/.test(sessions.get(sessionId)?.kind)
      && /^\/(?:plan|compact|goal)(?:\s|$)/.test(text.trimStart());
    const feedbackSequence = ++commandFeedbackSequence;
    commandFeedback.clear();
    // 只撤下与这段原文相同的那条待重发；别的没发出的消息还挂着（同会话可能有好几条）。
    bar._resendStrip?.forgetText(text);
    if (!nativeCommand) {
      bar._resendStrip?.fold?.();
      if (sessions.get(sessionId)?.channelPrimary === 'structured') channelUi.foldDecisions(sessionId);
    }
    // 命令执行中每秒刷新已用时间（/compact 可能要几十秒），结果回来或换了下一条命令就停；最多 10 分钟。
    let commandTicker = null;
    let stopCommandTicker = () => { if (commandTicker != null && typeof clearInterval === 'function') clearInterval(commandTicker); commandTicker = null; };
    if (nativeCommand && !dshPlanCommand) {
      const tickStartedAt = Date.now();
      const compacting = text.trim().split(/\s/)[0] === '/compact';
      // /compact：进度只写在状态行（「正在压缩上下文 · 已用 N 秒」），不再另弹浮层；结果和失败原因照旧在浮层给出。
      if (compacting) {
        compactingSessions.set(sessionId, tickStartedAt);
        const ownStop = stopCommandTicker;
        stopCommandTicker = () => {
          ownStop();
          if (compactingSessions.get(sessionId) === tickStartedAt) { compactingSessions.delete(sessionId); scheduleFloatingBarState(); }
        };
        scheduleFloatingBarState();
      } else commandFeedback.show(text.trim(), '正在执行…');
      if (typeof setInterval === 'function') commandTicker = setInterval(() => {
        const secs = Math.round((Date.now() - tickStartedAt) / 1000);
        if (feedbackSequence !== commandFeedbackSequence || secs > 600) { stopCommandTicker(); return; }
        if (compacting) scheduleFloatingBarState();
        else commandFeedback.show(text.trim(), `正在执行… 已用 ${secs} 秒`);
      }, 1000);
    }

    // 立即清 UI；原生会话继续在 Hub 输入框接收下一条消息。
    // 清空必须走 replaceContenteditableText（execCommand）：直接赋 textContent 会
    // 清掉原生撤销栈，误发之后 Ctrl+Z 拿不回原文。
    let session, kind, wasRunning, ptyCommand, optimisticCard = null;
    const previousRuntimeTruth = sessions.get(sessionId)?.runtimeTruth;
    let optimisticRuntimeTruth = null;
    const clientSubmissionId = require('node:crypto').randomUUID();
    const discardUnsentOptimisticCard = () => {
      // 只撤回本次尚未落盘的临时卡；权威历史以及送达未知的消息保持原样。
      if (optimisticCard?.dataset.optimistic === 'true'
        && optimisticCard.dataset.sessionId === String(sessionId)) optimisticCard.remove();
    };
    try {
      if (inputHistory && !fromQueue) {
        inputHistory.push(sessionId, userText);
        historyCursor.reset();
      }
      if (!override) {
        replaceContenteditableText(inputBox, '');
        clearFloatingInputDraft(sessionId);
      }
      terminal.scrollToBottom();
      session = (typeof sessions !== 'undefined' && sessions && typeof sessions.get === 'function')
        ? sessions.get(sessionId) : null;
      if (!fromQueue) focusAfterSend();
      kind = session && session.kind ? session.kind : null;
      wasRunning = session && getSessionRuntimeTruth(session).state === RUNTIME_RUNNING;
      // PTY 的已知本地斜杠命令（/compact、/model…）不一定开新的一轮，
      // 也就没有完成信号来收尾。乐观地标「运行中」会一直挂着（2026-09-25 真机：Codex /compact
      // 卡运行 3 分钟）。真开了一轮时 hook / rollout 会自己把状态推到运行。
      // CodeAgent 未知 slash 可能是技能，按普通发送跟踪，用 STARTING 的 15s TTL 兜底。
      ptyCommand = !nativeCommand && require('../core/codeagent-command-policy').isPtyLocalCommand(session, text);
      if (!nativeCommand && !ptyCommand) {
        clearSessionWaitingState(sessionId);
        if (!wasRunning) armPtyBurstFallback(sessionId);
      }
      if (!nativeCommand && !ptyCommand && isTranscriptCliKind(kind) && !wasRunning) markCodexCardWorking(sessionId, 'floating_input');
      // PTY Claude 与 Codex 对齐：点下发送就显示「开始」。首条消息要先等 CLI 就绪才粘贴，
      // 这段时间不能看起来毫无反应；STARTING 有 15s TTL，没有 hook 确认会自行过期。
      else if (!nativeCommand && !ptyCommand && !wasRunning && session?.agentRuntime === 'pty' && isClaudeRuntimeSession(session)) {
        const submittedAt = Date.now();
        notePtyTurnBoundary(session);
        observeSessionRuntime(session, { state: RUNTIME_STARTING, source: 'pty-local-submit',
          confidence: CONFIDENCE_SEMANTIC, observedAt: submittedAt, startedAt: submittedAt });
        scheduleSessionListRender();
      }

      // optimistic user-card：卡片视图下立即弹气泡，不等 transcript 写盘 + 250ms throttle reload。
      //   2026-05-10 用户反馈：在卡片视图按 Enter 后约 5 秒才看到自己的气泡卡。根因是 user 气泡
      //   也走 transcript reload 路径，但 Claude CLI 通常等 LLM call 启动才把 user entry append
      //   到 JSONL（实测 1-3s 滞后）。聊天 app 标准做法是发出即 mount，待权威 entry 到时 dedup。
      // 2026-09-07：这里原来逐家列 claude / codex / kimi，把 Gemini 漏在外面 —— Gemini 同样
      //   有卡片视图（isTranscriptCliKind 包含它），发出去却要等 transcript 落盘才冒出气泡。
      //   凡是卡片视图能渲染的 kind 都该立刻出卡，判据统一走这两个 helper。
      const cardCapableKind = !!kind && (isClaudeFamily(kind) || isTranscriptCliKind(kind));
      const acpQueueing = session?.runtimeBackend === 'acp' && ['running','waiting'].includes(session.nativeRuntime?.state);
      // pi（r39）和 DSH 一样：发送回执以终端里 pi 记下的那条为准，临时卡带上回执号才能被它认领，不会显示两张。
      const optimisticReceipt = isNativeAgent(session) || isDshCliSession(session) || /^(?:pi|opencode)(?:-resume)?$/.test(String(kind || '')) || isCodeAgentKind(kind)
        || (session?.purpose === 'hub-assistant' && !nativeCommand && !ptyCommand)
        || session?.channelPrimary === 'structured'
        ? { clientSubmissionId } : {};
      // 看不到就绪信号、只能重试的排队重发（opts.quiet）不先出临时气泡：被挡回时不会一闪一闪（审查 r2 P1-2）。
      if ((pane.isCard ? pane.isCard() : currentView === 'card') && cardCapableKind && !acpQueueing && !opts?.quiet && typeof mountOptimisticUserCard === 'function') {
        try {
          if (pane.optimistic) optimisticCard = pane.optimistic(text, kind, optimisticReceipt);
          else optimisticCard = mountOptimisticUserCard(sessionId, text, kind, optimisticReceipt);
        } catch (err) {
          console.warn('[optimistic user-card] mount failed:', err);
        }
      }

      // 2026-09-03：这里以前是开环的 —— 写完 paste 就按 700/900/1100ms 盲发三次 \r，
      //   发完不管。长 prompt 时 node-pty 的 inSocket 队列还没排空，三个 \r 全被并进
      //   BP_END 那一块当粘贴尾巴吃掉，内容折叠成 [Pasted text +N lines] 躺在输入框里，
      //   没人再按回车、也没有任何提示。现在整条交给主进程闭环：
      //   分块投喂 → 体积自适应 settle → 单发 \r → 等 UserPromptSubmit / task_started
      //   语义确认 → 缺确认才补一次回车 → 仍无确认就亮「补发」按钮。
      clearFloatingInputStuck(bar);
    } catch (error) {
      // History and optimistic UI precede dispatch. A synchronous error here
      // must not leave a cleared composer looking like a completed send.
      stopCommandTicker();
      discardUnsentOptimisticCard();
      console.warn('[floating-input] preparation failed before dispatch:', error);
      if (fromQueue) deferredSendQueue().settle(sessionId, queueAttempt);
      if (!readContenteditablePlainText(inputBox)) {
        floatingInputDrafts.set(sessionId, text);
        try { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        catch (restoreError) { inputBox.textContent = text; console.warn('[floating-input] draft restore failed:', restoreError); }
      }
      showToast('消息未发送：' + (error.message || '界面准备异常') + '。原文保留在输入框，可重试', 'error');
      bar._resendStrip?.show({ text, reason: error.message || '界面准备异常' });
      return;
    }
    // 上一轮还在跑：这条由终端里的 CLI 排队。发出这一刻就说清楚（确认要等 CLI 开工，可能要十几秒）；
    //   主进程看着它，CLI 没执行会放回输入框提醒（core/busy-queued-watch.js）。DSH 插话另有提示。
    // opencode 运行中不收新消息（会话类直接说明原因），这里不提示「已排在终端里」。
    if (wasRunning && !nativeCommand && session?.agentRuntime === 'pty' && !isNativeAgent(session) && !isDshCliSession(session) && !/^opencode(?:-resume)?$/.test(String(session?.kind || ''))
        && !require('../core/codeagent-command-policy').isPtyLocalCommand(session, text)) {
      // 不再每发一句弹长文 toast（2026-12-04 提示盘点 T39）：在这句的气泡上标一个灰色「排队中」，CLI 真正收下、
      //   记录里出现这句时乐观气泡被替换，标签随之消失；没执行的照旧由主进程放回输入框提醒（busy-queued-watch）。
      if (optimisticCard?.querySelector && !optimisticCard.querySelector('.channel-queued-chip')) {
        const chip = document.createElement('span');
        chip.className = 'turn-branch-chip channel-queued-chip';
        chip.textContent = '排队中 · 上一条结束后执行';
        chip.title = '这条已排在终端里，上一条结束后执行；没执行的话会放回输入框提醒你';
        (optimisticCard.querySelector('.turn-head') || optimisticCard).appendChild(chip);
      } else if (!optimisticCard) {
        // 纯终端 / 分屏终端侧没有气泡：输入框底栏挂一行灰字，几秒后收起。
        require('./composer-queued-note').showQueuedNote({ document, inputBox });
      }
    }
    const delivery = nativeCommand ? null : beginPromptDelivery(clientSubmissionId);
    // 卡片可能先于发送回执进入待核对。随本次发送保留原文，换工具时只填草稿。
    if (delivery && (session?.codeagentRunMode === 'serve' || session?.acpProfileId === 'codeagent-serve')) delivery.handoffDraft = userText;
    optimisticRuntimeTruth = session?.runtimeTruth;
    if (delivery) floatingPromptDeliveries.set(sessionId, delivery);
    const viewOrigin = sessions.get(sessionId)?.channelPrimary === 'structured'
      ? ((pane.isCard ? pane.isCard() : currentView === 'card') ? 'card' : 'terminal') : null;
    const inputBoxAtSend = inputBox, barAtSend = bar, sessionAtSend = session;
    const sendStartedAt = Date.now();
    let endSendWait;
    // 唤醒即可打字：会话还在唤醒（或唤醒失败）时，气泡先挂「排队中 · 唤醒后自动发送」，唤醒完成再走原来的提交闭环。
    Promise.resolve().then(() => awaitDormantWakeForSend(sessionId, optimisticCard)).then(wake => {
      if (wake !== 'ok') return { ok: false, notSent: true, wakeAborted: wake,
        message: wake === 'gone' ? '会话已关闭，这条没有发出' : `会话没有唤醒成功（${wake === 'timeout' ? '等了太久' : '启动失败'}），这条没有发出，原文已放回输入框` };
      const submission = ipcRenderer.invoke('session:send-prompt', { sessionId, text, clientSubmissionId, memoryIndex: true, fromComposer: true,
        ...(submittedSkill ? { codeagentSkill: submittedSkill } : {}), ...(viewOrigin ? { viewOrigin } : {}),
        ...(slashBypass ? { literal: true } : {}) });
      // 唤醒期间沿用“唤醒后自动发送”。只观察已发起的终端提交，不等待提示、不改变发送结果。
      try {
        const live = sessions.get(sessionId);
        if (!nativeCommand && !ptyCommand && !fromQueue && live?.agentRuntime === 'pty'
            && isCodeAgentKind(live.kind) && live.codeagentRunMode !== 'serve'
            && live.acpProfileId !== 'codeagent-serve' && live.purpose !== 'hub-assistant') {
          endSendWait = barAtSend._resendStrip?.waitFor?.(clientSubmissionId, sendStartedAt, wasRunning);
        }
      } catch (error) { console.warn('[composer] 无法显示发送提示', error.message); }
      return submission;
    }).then((result) => {
      endSendWait?.(result);
      // 用户点停止撤回的排队原话（引擎侧 CLAUDE_SUBMISSION_CANCELLED + notSent）：原文由停止那一次统一放回输入框
      // （nativeRuntime.returnedToInput），这里不再按「没发出」另放一份、也不亮重发条，免得输入框里出现两份。
      const returnedByStop = !!result?.notSent && [result?.error, result?.code].includes('CLAUDE_SUBMISSION_CANCELLED');
      // 明确没发成（含唤醒失败、会话在后台时）：若是从重发条发的，撤回卡片上的「已重发」标记（renderer/turn-error-help.js）。
      if (!result || (result.ok === false && !result.unconfirmed)) unmarkCardResent(sessionId, userText, text);
      // 唤醒期间输入栏会重建：下面的放回原文、重发条、运行状态都对此刻页面上的那一份做（审查 r1 P1-3）。
      const { inputBox, bar, session } = liveComposerFor(sessionId, inputBoxAtSend, barAtSend, sessionAtSend);
      // 结果回来了（含唤醒失败提前返回）：不论走哪个分支，命令计时都停。
      stopCommandTicker();
      // 暂时状态拒收（S22/S23/S28/S41：回答中 /compact、正在停止、配置待确认、助理上一条在提交）：
      //   主进程明确没发出，不放回输入框让用户重按，改成排队，就绪后自动发。
      const deferReason = !returnedByStop && require('./composer-deferred-send').reasonFromResult(result);
      // 排队的那条已被 5 分钟兜底清掉、原文已放回：迟到的结果（成功、失败、暂时拒收）一律不再处理，
      //   不重排、不弹报错、不挂重发条（审查 r4 P1-1）。按本次在途代号认，兜底后新排的那条不受影响。
      if (fromQueue && !deferredSendQueue().inFlight(sessionId, queueAttempt)) {
        if (result?.notSent) discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        if (nativeCommand && feedbackSequence === commandFeedbackSequence) commandFeedback.clear();
        return;
      }
      if (deferReason && !result?.wakeAborted) {
        discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        if (!wasRunning && session && session.runtimeTruth === optimisticRuntimeTruth && session.runtimeTruth?.state === RUNTIME_STARTING) session.runtimeTruth = previousRuntimeTruth;
        if (nativeCommand && feedbackSequence === commandFeedbackSequence) commandFeedback.clear();
        clearFloatingInputStuck(bar);
        bar?._deferSend?.(userText, deferReason, deferReason === 'answering' ? answeringBusy : transientBusy, { inputCleared: !override, skill: submittedSkill, attempt: queueAttempt });
        return;
      }
      if (fromQueue) {
        const owned = deferredSendQueue().settle(sessionId, queueAttempt);
        // 排队的这条自动发出却明确失败：原文接回输入框（框里已有新写的字就接在后面，不覆盖、不丢），说一句原因；
        //   不走下面那些按「刚从输入框发出」设计的放回分支（它们见框里有字就不放回）（审查 r3 P1-2）。
        if (owned && result && result.ok === false && !result.unconfirmed && !result.wakeAborted && !returnedByStop) {
          discardUnsentOptimisticCard();
          if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
          if (nativeCommand && feedbackSequence === commandFeedbackSequence) commandFeedback.clear();
          restoreDeferredText(sessionId, userText, 'failed', submittedSkill);
          showToast(`排队的消息没发出：${require('./composer-resend-strip').reasonText(result.message || result.error, '发送失败')}。原文已放回输入框`, 'error', { sessionId });
          return;
        }
      }
      if (result?.wakeAborted) {
        discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        let message = result.message;
        if (result.wakeAborted !== 'gone') {
          // 输入框空着就放回原文；已有新打的字（或连发了几条）时不覆盖，原文进重发条，一条都不丢。
          const onPage = inputBox.isConnected !== false;
          if (onPage && !readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, userText); saveFloatingInputDraft(sessionId, inputBox); }
          else if (onPage && bar && bar._resendStrip) { bar._resendStrip.show({ text: userText, reason: '会话没有唤醒成功' }); message = message.replace('原文已放回输入框', '原文在输入框上方的重发条里'); }
          else {
            // 输入框不在页面上（整屏超时页）：接在草稿后面，下次打开输入框时都在。
            const kept = floatingInputDrafts.get(sessionId);
            const back = kept ? `${kept}\n\n${userText}` : userText;
            floatingInputDrafts.set(sessionId, back);
            nativeDraftControllers.get(sessionId)?.change(back); // 存盘那份也要改，否则再打开时会用发送后的空稿盖掉
          }
        }
        clearFloatingInputStuck(bar);
        // 斜杠命令遇上唤醒失败：命令结果栏不能停在「正在执行… 已用 N 秒」，改成没执行的原因。
        if (nativeCommand && feedbackSequence === commandFeedbackSequence) commandFeedback.show(text.trim(), message, true);
        showToast(message, result.wakeAborted === 'gone' ? 'info' : 'error', { sessionId });
        return;
      }
      if (isCodeAgentKind(kind) && result?.stopped) {
        if (result.notSent) discardUnsentOptimisticCard();
        else turnCardRenderer.markUserStopped(sessionId, optimisticCard);
        if (delivery) { delivery.dismissed = true; delivery.status = 'stopped'; }
        if (!wasRunning && session.runtimeTruth === optimisticRuntimeTruth && session.runtimeTruth?.state === RUNTIME_STARTING) session.runtimeTruth = previousRuntimeTruth;
        if (result.notSent) {
          require('./composer-codeagent-input').restoreRecoveredPrompt(inputBox, { text, skill: submittedSkill }, { document, window, session, onChange: () => saveFloatingInputDraft(sessionId, inputBox) });
        }
        clearFloatingInputStuck(bar);
        if (result.notSent) showToast('已停止，未发送的内容已放回输入框', 'info');
        return;
      }
      if (isCodeAgentKind(kind) && result?.code === 'codeagent-input-residual') {
        discardUnsentOptimisticCard();
        if (delivery) delivery.dismissed = true;
        if (!wasRunning && session.runtimeTruth === optimisticRuntimeTruth && session.runtimeTruth?.state === RUNTIME_STARTING) session.runtimeTruth = previousRuntimeTruth;
        require('./composer-codeagent-input').restoreRecoveredPrompt(inputBox, { text, skill: submittedSkill }, { document, window, session, onChange: () => saveFloatingInputDraft(sessionId, inputBox) });
        showToast('终端输入框未能清空，请到终端确认后再发送', 'error', { sessionId, forceSend: true });
        clearFloatingInputStuck(bar);
        return;
      }
      if (submittedSkill) {
        try { skillComposer.recordSkillUse(localStorage, skillAccount, submittedSkill, result); }
        catch { console.warn('[codeagent-skills] recent-use save failed'); }
      }
      // 排队（终端这一轮在跑 / CodeAgent 服务端正忙 / 交接中）的气泡标「排队中」，带撤回、打断并发送。
      if (session?.channelPrimary === 'structured' && channelUi.handleSubmitResult(sessionId, result, userText)) {
        discardUnsentOptimisticCard();
        if (delivery) { delivery.dismissed = true; if (floatingPromptDeliveries.get(sessionId) === delivery) floatingPromptDeliveries.delete(sessionId); }
        // 放回用户打的原文（不是改写后发给引擎的那条，例如 /cost → /usage）。
        if (!readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, userText); saveFloatingInputDraft(sessionId, inputBox); }
        return;
      }
      if (result?.notSent) discardUnsentOptimisticCard();
      if (session?.channelPrimary === 'structured' && result?.ok && result.queued && optimisticCard) channelUi.markQueued(sessionId, optimisticCard, result);
      // 结构化 Claude 回合中卡片发话（插话）：气泡标「排队中」带撤回 / 打断并发送（真机 A15）。只认 Claude（DSH 的插话另有说法）；
      // 放在回执比对之前：连发几句时后一句会替换「当前这次发送」，前一句也要标上。
      if (result?.ok !== false && result?.sendStatus === 'steered' && session?.channelPrimary === 'structured' && optimisticCard
        && require('../core/slash-command-route').familyOfSession(session) === 'claude'
        && channelUi.markSteered(sessionId, optimisticCard, { clientSubmissionId, text })) {
        if (result.receipt) updateFloatingPromptReceipt(result.receipt);
        // 气泡上已标「排队中」并带撤回 / 打断并发送，不再另弹 toast（2026-12-04 提示盘点 T42）。
        if (floatingPromptDeliveries.get(sessionId) === delivery) inputBox.focus();
        return;
      }
      if (nativeCommand) {
        stopCommandTicker();
        if (feedbackSequence !== commandFeedbackSequence) return;
        const failed = !result?.ok || result.sendStatus === 'stuck';
        // 没执行的命令（拼错、被拦）：原文放回输入框，改好再发。
        if (failed && result?.notSent && !returnedByStop && !readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, userText); saveFloatingInputDraft(sessionId, inputBox); }
        // CodeAgent-Lite「没有这个命令」：同一句再按一次 Enter 就当普通话原样发（literal）。
        const liteCode = result?.code || result?.error;
        if (failed && liteCode === 'lite-unknown-command') inputBox._slashBypassText = userText;
        // /undo 待确认：原文放回，下一次回车照常按命令发（就是确认）。
        if (failed && liteCode === 'lite-undo-confirm') inputBox._liteRetryText = userText;
        if (failed && (result?.notSent || ['lite-unknown-command', 'lite-undo-confirm'].includes(liteCode))) {
          // 放回的原文以「/」开头会弹出技能补全框，回车会被它当成「插入」吃掉：收起它，下一次回车直接发（审查 r2 P2）；也免得盖住说明和「打开终端」按钮。
          if (typeof setTimeout === 'function') setTimeout(() => bar._codeagentSkills?.close(), 0);
        }
        // CodeAgent-Lite 终端专用命令已在后台终端代输入：切到「后台」看结果。
        if (!failed && result?.openBackstage && activeSessionId === sessionId && currentView !== 'pty') applyViewMode('pty');
        requestCardIncrementalRefresh(sessionId, { reason: 'command-result' });
        if (dshPlanCommand && !failed && !result?.unconfirmed && !result?.commandOutput) return;
        commandFeedback.show(text.trim(), failed ? (result?.message || result?.error || '命令未执行，请重试')
          : (result.commandOutput || (['native-command','acp-command'].includes(result.mode) ? '命令已执行。' : '已提交给引擎，执行进度见卡片。')), failed, !!result?.unconfirmed, terminalAction(result));
        return;
      }
      if (floatingPromptDeliveries.get(sessionId) !== delivery) {
        if (delivery.status !== 'confirmed' && result?.receipt?.status !== 'confirmed' && !result?.ok && !result?.unconfirmed) {
          const excerpt = text.replace(/\s+/g, ' ').slice(0, 32);
          showToast(`较早的消息${result?.notSent ? '未发送' : '发送未完成'}（${excerpt}）：${require('./composer-resend-strip').reasonText(result?.message || result?.error, '发送失败')}。可按↑找回原文${result?.notSent ? '' : '，请先到后台核对'}`, 'error', { sessionId });
        }
        return;
      }
      if (result?.ok && result.mode === 'native-command') {
        updateFloatingPromptReceipt({sessionId,clientSubmissionId,status:'confirmed'}); // 提示盘点 T44：回执已标完成，不再弹 toast
        return;
      }
      if (result?.receipt) updateFloatingPromptReceipt(result.receipt);
      if (delivery.status === 'confirmed' || delivery.status === 'content-mismatch') return;
      // DSH 执行中插话：原生 user/message 可能要等当前步骤结束才落盘，不能把
      //   这句话当成「已在执行」的空等。气泡先标「插话」，终端与卡片都如实显示。
      if (result?.sendStatus === 'steered' && session?.runtimeBackend !== 'acp') {
        const head = optimisticCard && optimisticCard.querySelector && optimisticCard.querySelector('.turn-head');
        if (head && !head.querySelector('.turn-steer-chip')) {
          const chip = document.createElement('span');
          chip.className = 'turn-branch-chip turn-steer-chip';
          chip.title = '这条消息是在执行中插话，DSH 在当前步骤结束后收到';
          chip.textContent = '插话';
          head.insertBefore(chip, head.querySelector('.turn-meta') || null);
        }
        // 提示盘点 T45：气泡上已有「插话」标签与悬停说明，不再弹 toast。
        inputBox.focus();
        return;
      }
      // 终端会话里的菜单类命令：没看到结果就如实说，不当成已执行。
      if (result?.mode === 'interactive-command' && (result.unconfirmed || result.code === 'codeagent-command-not-typed')) commandFeedback.show(text.trim(), result.message, !result.ok, !!result.unconfirmed, terminalAction(result));
      if (result && result.ok && result.sendStatus !== 'stuck') return;
      if (result?.sendStatus === 'content-mismatch') return;
      // CLI 还不能接收输入时，恢复明确未发送的原文并说明原因。
      if (!result?.ok && result?.notSent && session?.agentRuntime === 'pty') {
        delivery.dismissed = true;
        updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: 'failed' });
        // 菜单未关闭且没有新输出时，也要撤销本次发送的乐观工作状态。
        if (isCodeAgentKind(kind)) terminalActivityMonitor.observeRuntimeState(sessionId);
        if (!readContenteditablePlainText(inputBox)) { replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox); }
        // 命令没打进终端：说明和「打开终端」已经显示在输入框上方，不再叠弹窗，也别让命令列表盖住它。
        if (result.code === 'codeagent-command-not-typed') { setTimeout(() => bar._codeagentSkills?.close(), 0); return; }
        // CLI 已退出（2026-11-20）：提示旁给「重启会话并重发」一键，并带上终端最后几行作退出原因；找不到 CLI 的走一键安装，不给重发。
        const exited = result.code === 'cli-exited' && !result.missingCli;
        if (exited) showToast('消息未发送：' + (result.message || 'CLI 已退出'), 'error', { sessionId, resendText: text, terminalTail: Array.isArray(result.terminalTail) ? result.terminalTail : [] });
        // 菜单拒收只显示常驻重发条；其他失败仍保留安装、重启等原有恢复入口。
        else if (result.missingCli || !isCodeAgentKind(kind) || !CODEAGENT_MENU_REASONS.has(session._ptyRuntimeReason) || !bar._resendStrip) showToast('消息未发送：' + (result.message || 'CLI 暂时不能接收输入'), 'error', { sessionId });
        bar._resendStrip?.show({ text, reason: result.message || 'CLI 暂时不能接收输入' });
        for (const other of document.querySelectorAll('.floating-input-bar')) {
          if (other.dataset.sessionId === sessionId) clearFloatingInputStuck(other);
        }
        return;
      }
      const reason = result && result.ok ? 'no-ack' : (result && result.error) || 'send-failed';
      console.warn(`[floating-input] prompt not acknowledged for ${sessionId.slice(0, 8)}: ${reason}`);
      // 明确未发送的结果单独处理，不当作送达未知。
      if (result?.notSent && (isNativeAgent(session) || session?.agentRuntime === 'pty')) delivery.dismissed = true;
      updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: result?.ok || result?.unconfirmed ? 'unconfirmed' : 'failed' });
      // PTY 会话也可能明确「未发送」（例如 CLI 启动选择框还挂着）：原文放回输入框，
      // 提示原因，不亮「补发」——补发会把同一段文字塞进同一个选择框。
      if (returnedByStop) {
        for (const other of document.querySelectorAll('.floating-input-bar')) if (other.dataset.sessionId === sessionId) clearFloatingInputStuck(other);
        return;
      }
      if ((isNativeAgent(session) || session?.agentRuntime === 'pty') && !result?.ok && !result?.unconfirmed) {
        // A failed new send remains actionable, without a manual-reconciliation
        // panel. Only an explicitly unsent prompt can safely return to draft.
        if (result?.notSent && !readContenteditablePlainText(inputBox)) {
          replaceContenteditableText(inputBox, text); saveFloatingInputDraft(sessionId, inputBox);
        }
        if (result?.notSent) {
          showToast('消息未发送：' + (result.message || '连接暂不可用'), 'error', { sessionId });
          bar._resendStrip?.show({ text, reason: result.message || '连接暂不可用' });
          for (const other of document.querySelectorAll('.floating-input-bar')) {
            if (other.dataset.sessionId === sessionId) clearFloatingInputStuck(other);
          }
          return;
        }
      }
      // 明确失败仍要告知：输入框在发送前已清空，
      // 这里说明原因并把原文放回（可能已部分写进终端，所以提示先核对，不自动重发）。
      if (!result?.ok && !result?.unconfirmed) {
        reportFloatingSendFailure(sessionId, inputBox, text, result?.message || result?.error || '发送失败', clientSubmissionId, result);
        return;
      }
    }).catch((err) => {
      endSendWait?.();
      // 已被 5 分钟兜底清掉的那次（原文早已放回）：迟到的抛错不再走下面的报错 / 重发分支（审查 r4 P1-1）。
      if (fromQueue && !deferredSendQueue().settle(sessionId, queueAttempt)) return;
      const { inputBox, session } = liveComposerFor(sessionId, inputBoxAtSend, barAtSend, sessionAtSend);
      if (nativeCommand) {
        stopCommandTicker();
        if (feedbackSequence === commandFeedbackSequence) commandFeedback.show(text.trim(), err.message || '命令提交失败', true);
        return;
      }
      if (floatingPromptDeliveries.get(sessionId) !== delivery) {
        if (delivery.status !== 'confirmed') showToast(`较早的消息提交未确认（${text.replace(/\s+/g, ' ').slice(0, 32)}）：${require('./composer-resend-strip').reasonText(err.message)}。请到后台核对，可按↑找回原文`, 'error');
        return;
      }
      if (delivery.status === 'confirmed' || delivery.status === 'content-mismatch') return;
      console.warn('[floating-input] send-prompt IPC failed:', err && err.message);
      unmarkCardResent(sessionId, userText, text);
      if (isNativeAgent(session)) showToast('发送未完成：' + err.message, 'error');
      else reportFloatingSendFailure(sessionId, inputBox, text, err && err.message || '发送通道异常', clientSubmissionId);
      updateFloatingPromptReceipt({ sessionId, clientSubmissionId, status: 'failed' });
    });
  }

  inputBox.addEventListener('keydown', (e) => {
    // IME composition (中/日/韩) 中, 回车是给候选词用的, 不是给应用层。
    // 不放行就会出现:中文按回车选词被当作"发送"+清空输入框,数字纯 ASCII 不受影响。
    // ↑/↓ 同理：候选词翻页也用方向键，抢过来会让中文输入没法选词。
    if (e.isComposing || e.keyCode === 229) return;
    // CodeAgent-Lite「没有这个命令」后原文放回输入框：这时回车是「按原文发出」，不交给技能补全框（它会把回车当成插入）。
    if (e.key === 'Enter' && !e.shiftKey && [inputBox._slashBypassText, inputBox._liteRetryText].some(t => t != null && t === readContenteditablePlainText(inputBox))) codeagentSkills?.close();
    else if (codeagentSkills?.onKeyDown(e)) return;
    if (slashPicker?.onKeyDown(e)) return;
    if (inputBox._matePicker?.onKeyDown(e)) return;
    // 终端停在选择菜单上（卡片输入框上方有提示条）且输入框为空：↑↓/回车交给终端，不翻历史、不发空消息
    if (ptyAttention.forwardKey(e, !contenteditableHasText(inputBox))) return;
    const enterKey = require('./composer-enter-key'), enterMode = enterKey.readMode(localStorage);
    if (enterKey.isSendKey(e, enterMode)) {
      e.preventDefault();
      sendInput();
      return;
    }
    if (enterKey.isNewlineKey(e, enterMode)) {
      e.preventDefault();
      document.execCommand('insertLineBreak');
      return;
    }
    if (inputHistory) {
      const hasModifier = e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
      const ctx = {
        key: e.key,
        hasModifier,
        isBrowsing: historyCursor.isBrowsing(),
        isEmpty: !contenteditableHasText(inputBox),
        caretAtStart: editResendHistoryReady || isCaretAtContenteditableStart(inputBox),
      };
      const hit = historyApi.shouldRecallOlder(ctx)
        ? historyCursor.older(readContenteditablePlainText(inputBox))
        : (historyApi.shouldRecallNewer(ctx) ? historyCursor.newer() : null);
      // hit 为 null（已经翻到底）时什么都不做，让 ↑/↓ 保持原生行为，别把草稿吃掉。
      if (hit) {
        editResendHistoryReady = false;
        e.preventDefault();
        applyHistoryText(hit.text);
        return;
      }
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      // 浏览历史时 Esc 先退出浏览态并还原草稿，第二下才把焦点交回终端。
      if (inputHistory && historyCursor.isBrowsing()) {
        let restored = historyCursor.newer();
        while (restored && !restored.restoredDraft) restored = historyCursor.newer();
        if (restored) applyHistoryText(restored.text);
        historyCursor.reset();
        return;
      }
      // CodeAgent-Lite 忙时 Esc = 停止本轮（与 CLI 一致）；没有在跑时照旧把焦点交回。
      // 弹窗、浮层、菜单开着时 Esc 归它们（关浮层），不停 AI。
      const escTarget = sessions.get(sessionId);
      if (escTarget?.codeagentRunMode === 'serve' && escTarget.nativeRuntime?.liteParity?.escStop !== false
          && ['running', 'waiting'].includes(escTarget.nativeRuntime?.state) && escTarget.nativeRuntime?.cancellation?.status !== 'pending'
          && !liteEscOverlayOpen()) {
        e.stopPropagation();
        stopBtn.click();
        return;
      }
      focusAfterSend();
    }
  });

  inputBox.addEventListener('input', () => {
    if (!applyingHistory) editResendHistoryReady = false;
    // 用户自己动手改了内容就退出浏览态：下一次 ↑ 从最新一条重新开始，
    // 而不是接着上次的下标往上翻（那样会跳过刚改出来的这条）。
    // 历史召回本身也是 execCommand，同样会触发 input —— 用 applyingHistory 挡掉，
    // 否则连按两下 ↑ 只会在第一条上原地打转。
    if (inputHistory && !applyingHistory && historyCursor.isBrowsing()) historyCursor.reset();
    // 倒计时中打字立即撤消自动续跑（读 textContent 不触发强制重排）。
    if (inputBox.textContent && typeof cancelAutoResumeForTyping === 'function') cancelAutoResumeForTyping(sessionId);
    // 运行期防抖落盘（修 #3324）：避免流式输出高峰每敲一字都同步读 innerText + IPC 写盘导致掉帧。
    // 首读未返回前先同步写入控制器以置位 changedBeforeRead（此时控制器不发 IPC），防读盘回包覆写吞字（P0-1）。
    const draftCtl = nativeDraftControllers.get(sessionId);
    if (hasDurableDraft(sessions.get(sessionId)) && !draftCtl?.state?.current) {
      saveFloatingInputDraft(sessionId, inputBox);
    } else {
      composerDraftDebouncer.schedule(sessionId, inputBox);
    }
  });
  inputBox.addEventListener('blur', () => {
    composerDraftDebouncer.flush(sessionId);
    nativeDraftControllers.get(sessionId)?.flushNow?.();
  });

  // 卡片优化（2026-05-03）：粘贴图片到浮动输入框 → save-clipboard-image
  //   IPC 取得绝对路径 → execCommand('insertText') 插入到 caret 位置。
  //   语义与 xterm 的 handlePasteForSession 一致（用户粘图后路径文字流到 PTY）。
  attachContenteditablePasteImage(inputBox, { collapseLongText: true, imageChips: true });
  // 长文本粘贴块：悬停预览原文，复制/剪切时写出原文。
  pasteChips.attachPasteChipBehaviors(inputBox, { document, window });

  sendBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    sendInput();
  });
  // 排队的这条到点：普通消息走 sendInput 闭环；终端命令（S11）再走一次开终端代输入。
  bar._deferredFire = (text, mode, skill = null, reason = '', attempt = null) => {
    if (mode !== 'terminal-command') { sendInput(text, { fromQueue: true, queueAttempt: attempt, skill, quiet: !!require('./composer-deferred-send').REASONS[reason]?.blind }); return; }
    void openCodeAgentSkillsMenu(sessionId, { ...pane, composer: bar }, text).then(result => {
      if (result?.deferred) deferredSendQueue().enqueue({ sessionId, text, reason: result.deferred, attempt });
      else if (deferredSendQueue().settle(sessionId, attempt) && !result?.ok) restoreDeferredText(sessionId, text, 'failed');
    }, () => { if (deferredSendQueue().settle(sessionId, attempt)) restoreDeferredText(sessionId, text, 'failed'); });
  };
  bar._deferSend = deferSend;

  bar.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) return;
    // 提问、授权、填表等内容放不下时自己滚，不把滚轮转给后面的终端（#3132：4 个问题的提问框滚不动）。
    if (require('./composer-wheel').scrollsInsideComposer(e.target, bar)) return;

    const targetInput = e.target && e.target.closest && e.target.closest('.floating-input-box');
    if (targetInput && targetInput.scrollHeight > targetInput.clientHeight) {
      const maxTop = Math.max(0, targetInput.scrollHeight - targetInput.clientHeight);
      const canScrollInput = (e.deltaY < 0 && targetInput.scrollTop > 0)
        || (e.deltaY > 0 && targetInput.scrollTop < maxTop);
      if (canScrollInput) return;
    }

    const cached = terminalCache.get(sessionId);
    const vp = getTerminalViewport(cached);
    if (!vp) return;

    e.preventDefault();
    markCodexUserScrollIntent(sessionId, cached, { detachFromBottom: e.deltaY < 0 });
    // The floating composer is outside the native screen. Codex fullscreen
    // routes wheel input by coordinates; a synthetic event at (0,0) hits its
    // sticky heading and does nothing. Forward over the transcript instead.
    const screen = cached.terminal.element?.querySelector('.xterm-screen') || vp;
    const rect = screen.getBoundingClientRect();
    vp.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      deltaX: e.deltaX,
      deltaY: e.deltaY,
      deltaMode: e.deltaMode,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
    }));
    updateCodexFollowBottomFromUserScroll(sessionId, cached);
  }, { passive: false });

  // 输入框建好后把「问一下」「后台」「文件夹」搬进来（只给当前聚焦的会话；顶栏先画、输入框后建）。
  queueMicrotask(() => { if ((sessionSplit?.focusedId() || activeSessionId) === sessionId && !currentAppToolbarView()) dockSessionControls(sessionId); });
  bar.addEventListener('click', (e) => e.stopPropagation());
  bar.addEventListener('mousedown', (e) => e.stopPropagation());


  return {
    dispose() {
      // A hidden contenteditable's innerText collapses to textContent, losing
      // DIV/BR line breaks. Flush pending debounced input before detaching while visible.
      composerDraftDebouncer.flush(sessionId);
      if (inputBox.getClientRects().length) saveFloatingInputDraft(sessionId, inputBox, { immediate: true });
      nativeDraftControllers.get(sessionId)?.flushNow?.();
      composerSize.dispose();
      bar._composerFit?.dispose();
      composerCollapse?.dispose();
      composerTools.dispose();
      voiceInput.dispose();
      composerScene.dispose();
      promptPolish.dispose();
      codexControls.dispose?.();
      codeagentSkills?.dispose();
      slashPicker?.dispose();
      matePicker?.dispose();
      claudeAccountChip.dispose();
      codexAccountChip.dispose();
      permissionChip.dispose();
      ptyAttention.dispose();
      if (chromeObserver) chromeObserver.disconnect();
      // 输入栏拆掉后变量必须归零，否则卡片层会一直给一条不存在的栏留空白。
      if (panel && bar.parentNode === panel) panel.style.setProperty('--fi-bar-h', '0px');
      if (bar.parentNode) bar.parentNode.removeChild(bar);
      scheduleDetachedInputLift();
    },
  };
}

// T2：头部的状态药丸收成面包屑末尾的一个 6px 点。文案（工作中 / 在等你回答 /
// 已断开）由 composer 的状态行负责念——那里正对着输入框，是用户真正在看的地方；
// 头部只保留「这个会话现在活不活」这一位信息，颜色说完即可。
function paintTerminalRuntimeStatus(element, session, now = Date.now()) {
  if (!element || !session) return null;
  const runtime = deriveSessionRuntimeStatus(session, {
    now,
    isRunning: isSessionCardWorking(session),
  });

  const nextClassName = `terminal-crumb-dot ${runtime.state}`;
  if (element.className !== nextClassName) element.className = nextClassName;
  if (element.dataset.runtimeState !== runtime.state) element.dataset.runtimeState = runtime.state;
  if (element.dataset.provider !== runtime.provider) element.dataset.provider = runtime.provider;
  if (element.title !== runtime.visibleText) element.title = runtime.visibleText;
  if (element.getAttribute('aria-label') !== runtime.ariaLabel) {
    element.setAttribute('aria-label', runtime.ariaLabel);
  }
  return runtime;
}

function stopTerminalRuntimeStatusTicker() {
  if (!_terminalRuntimeStatusTicker) return;
  clearInterval(_terminalRuntimeStatusTicker);
  _terminalRuntimeStatusTicker = null;
}

function composerBarForTicker() {
  const bar = document.querySelector('.terminal-panel .floating-input-bar');
  return bar && typeof bar._paintComposer === 'function' ? bar : null;
}

function syncTerminalRuntimeStatusTicker(session) {
  const statusElement = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  // composer 的状态行有「正在工作 · 38s」和「N 分钟前完成上一轮」两句会自己走的文案，
  // 所以只要输入栏在，秒表就得走 —— 不再只在卡片视图下跳。
  // 面包屑的状态点 T2 起在两个视图里都挂在头部，所以它也不再按视图分叉。
  const shouldTick = !!session && (!!statusElement || !!composerBarForTicker());
  if (!shouldTick) {
    stopTerminalRuntimeStatusTicker();
    return;
  }
  if (_terminalRuntimeStatusTicker) return;
  _terminalRuntimeStatusTicker = setInterval(() => {
    if (document.hidden) return;
    if (!activeSessionId) {
      stopTerminalRuntimeStatusTicker();
      return;
    }
    const active = sessions.get(activeSessionId);
    const target = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
    const bar = composerBarForTicker();
    if (!active || (!target && !bar)) {
      stopTerminalRuntimeStatusTicker();
      return;
    }
    const now = Date.now();
    if (target) paintTerminalRuntimeStatus(target, sessions.get(sessionSplit?.focusedId()) || active, now);
    if (bar) bar._paintComposerClock(active, now);
    sessionSplit?.secondary()?.updateStatus({clockOnly:true,now});
  }, 1000);
}

// 2026-07-19 maintainer · 方案C：刷新浮动输入栏的 ctx chip 与中断钮（跟随 active session 状态）。
//   调用时机：mountFloatingInput 后 + 每次 renderSessionList（status 事件驱动）。
// session-updated arrives several times a second for every running agent, yet
// only the focused composer is painted, and each paint re-syncs the split
// selector over all sessions. Paint at most once per frame for those events.
let floatingBarStateFrame = null;
function scheduleFloatingBarState() {
  if (floatingBarStateFrame) return;
  floatingBarStateFrame = requestAnimationFrame(() => {
    floatingBarStateFrame = null;
    updateFloatingBarState();
  });
}

function updateFloatingBarState() {
  window.codeagentQuotaBar?.render();
  // 切会话（含只读会话、关掉最后一个会话）后重算右下角提示的避让高度。
  syncHubInputLift();
  sessionSplit?.sync();
  if (!activeSessionId) {
    syncTerminalRuntimeStatusTicker(null);
    return;
  }
  const s = sessions.get(activeSessionId);
  if (!s) {
    syncTerminalRuntimeStatusTicker(null);
    return;
  }
  terminalCache.get(activeSessionId)?._codexBackstage?.updateStatus();
  if (s.channelPrimary === 'structured') {
    if (!_channelStateFetched.has(activeSessionId)) { _channelStateFetched.add(activeSessionId); void channelUi.refreshState(activeSessionId); }
    terminalCache.get(activeSessionId)?._codexBackstage?.setChannel?.(channelUi.statusFor(s));
  }
  channelUi.paintDecisions(activeSessionId);

  // The header used to be a one-time snapshot from showTerminal(), while the
  // sidebar and composer followed live state. Keep all three surfaces aligned.
  const status = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-crumb-dot');
  if (status) paintTerminalRuntimeStatus(status, sessions.get(sessionSplit?.focusedId()) || s);
  syncTerminalRuntimeStatusTicker(s);

  const bar = document.querySelector('.terminal-panel .floating-input-bar');
  if (!bar) return;
  // ctx 环、模型 / 思考档 chip、状态行、发送与停止全部由 composer 自己那一处画完。
  // 以前这里另算一份 ctx 文案和一份停止键判据，等于同一件事有两个作者。
  if (typeof bar._paintComposer === 'function') bar._paintComposer(s);
}

// 2026-07-21 maintainer [修进行中误判]：周期性兜底回收"卡死的进行中"。
//   此前回收路径都有洞：hook 系（claude）stop hook 丢失/hook server 掉线/事件错过时
//   无任何回收 → 实测卡在运行中 4 小时；card 系的 45min maxAge 只在静默计时器里
//   检查（完全无输出时永远不会触发）；gcWorking 在 watcher 卡死且无 turn-complete 时
//   永久置位。规则：
//   - card 系：hasSemanticCardWorking 的 45min maxAge（每次扫都真正执行）
//   - hook 系：45min 无任何 PTY 输出判卡死（_lastOutputTs 由 onTerminalOutput/语义起点维护）
//   - gcWorking：8s 无任何 partial-update（活着的 watcher 每 1.5s 必有 streaming）
function sweepStaleRunning() {
  const now = Date.now();
  let dirty = false;
  for (const s of sessions.values()) {
    if (isNativeAgent(s)) continue;
    if (s.status === 'running' && (s._runSource === 'semantic' || s._runSource === 'pty-semantic')) {
      if (s._agentWorking === 'card' && !hasSemanticCardWorking(s)) {
        const truth = getSessionRuntimeTruth(s, { now });
        const freshStrongPty = truth.state === RUNTIME_RUNNING
          && truth.confidence === CONFIDENCE_STRONG
          && now - Number(truth.observedAt || 0) <= 10 * 1000;
        if (freshStrongPty) {
          s._runSource = 'pty-semantic';
          s._agentWorking = 'pty';
        } else {
          s._runSource = null;
          s._agentWorking = null;
          observeSessionRuntime(s, {
            state: RUNTIME_UNKNOWN,
            source: 'stale-card-runtime',
            confidence: CONFIDENCE_INFERRED,
            observedAt: now,
            reason: 'missing-turn-complete',
          });
        }
        dirty = true;
      } else if (s._agentWorking === 'hook' && s._lastOutputTs && now - s._lastOutputTs > 45 * 60 * 1000) {
        s._runSource = null;
        s._agentWorking = null;
        observeSessionRuntime(s, {
          state: RUNTIME_UNKNOWN,
          source: 'stale-claude-hook-runtime',
          confidence: CONFIDENCE_INFERRED,
          observedAt: now,
          reason: 'missing-stop-or-pty-evidence',
        });
        dirty = true;
      } else if (s._agentWorking === 'pty' && s._lastOutputTs && now - s._lastOutputTs > 45 * 60 * 1000) {
        s._runSource = null;
        s._agentWorking = null;
        observeSessionRuntime(s, {
          state: RUNTIME_UNKNOWN,
          source: 'stale-pty-runtime',
          confidence: CONFIDENCE_INFERRED,
          observedAt: now,
          reason: 'no-current-runtime-evidence',
        });
        dirty = true;
      }
    }
    if (s.gcWorking && s._gcWorkingLastTs && now - s._gcWorkingLastTs > GC_WORKING_FRESH_MS) {
      s.gcWorking = false;
      dirty = true;
    }
  }
  if (dirty) scheduleSessionListRender();
}
setInterval(sweepStaleRunning, 60 * 1000);

// 原生记录停在一轮中间。以前它们和普通空闲、休眠长得一样。主进程只读记录尾部判断，这里只挂标记，
// 侧栏经 sessionRuntimeIssue 显示；不续跑、不重发。
// 用户点开看过记在本机（按「这一轮从哪条记录开的头」），会话对象被唤醒替换或 Hub 再重启都不会重新亮起。
const UNFINISHED_TURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const UNFINISHED_TURN_ACK_KEY = 'hub.unfinishedTurnAck.v1';
const unfinishedTurnAckKey = mark => String(Number(mark && (mark.openedAt || mark.lastAt)) || 0);
function readUnfinishedTurnAcks() {
  try { const v = JSON.parse(localStorage.getItem(UNFINISHED_TURN_ACK_KEY) || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}
function rememberUnfinishedTurnAck(sessionId, mark) {
  try {
    const acks = readUnfinishedTurnAcks();
    acks[sessionId] = unfinishedTurnAckKey(mark);
    const ids = Object.keys(acks);
    for (const id of ids.slice(0, Math.max(0, ids.length - 400))) delete acks[id];
    localStorage.setItem(UNFINISHED_TURN_ACK_KEY, JSON.stringify(acks));
  } catch { /* 存不下只影响重启后是否重亮 */ }
}
let _unfinishedTurnScanRunning = false;
async function scanUnfinishedTurns() {
  if (_unfinishedTurnScanRunning) return;
  _unfinishedTurnScanRunning = true;
  try {
    const now = Date.now();
    const { familyOf } = require('../core/unfinished-turn.js');
    // 已归档的会话不拽回「异常」分组（审查阻断）：归档记录先读到，读不到时 isArchived 一律为否，与侧栏同口径。
    if (!sidebarArchiveController.loaded()) await sidebarArchiveController.refresh();
    const archived = s => sidebarArchiveController.isArchived(s, { state: s.status === 'dormant' ? 'dorm' : 'idle', unread: false, now,
      folder: sidebarFoldersController?.folderOf ? sidebarFoldersController.folderOf(s) : null });
    const items = [];
    let dirty = false;
    for (const s of sessions.values()) {
      if (!s || s.hiddenFromSidebar || s.meetingId || !familyOf(s.kind)) continue;
      if (archived(s)) { if (s.unfinishedTurn) { delete s.unfinishedTurn; dirty = true; } continue; }
      if (!s.transcriptPath && !(isCodeAgentKind(s.kind) && s.ccSessionId)) continue;
      if (isNativeAgent(s)) continue;
      const activeAt = Math.max(Number(s.updatedAt) || 0, Number(s.lastMessageTime) || 0, Number(s.lastCompletedAt) || 0);
      if (now - activeAt > UNFINISHED_TURN_WINDOW_MS) continue;
      items.push({ id: s.id, kind: s.kind, transcriptPath: s.transcriptPath || '', ccSessionId: s.ccSessionId || '', cwd: s.cwd || '',
        codeagentConfigDir: s.codeagentConfigDir || '', codeagentPoolAccount: s.codeagentPoolAccount || '' });
    }
    if (!items.length) { if (dirty) scheduleSessionListRender(); return; }
    const results = await ipcRenderer.invoke('session:scan-unfinished-turns', { items });
    const acks = readUnfinishedTurnAcks();
    for (const [id, result] of Object.entries(results || {})) {
      const s = sessions.get(id);
      if (!s || !result) continue;
      if (result.state === 'unfinished') {
        if (s.unfinishedTurn && s.unfinishedTurn.lastAt === result.lastAt) continue;
        const mark = { lastAt: result.lastAt, openedAt: result.openedAt || 0, reason: result.reason, message: result.message, acknowledged: false };
        mark.acknowledged = acks[id] === unfinishedTurnAckKey(mark);
        s.unfinishedTurn = mark;
        dirty = true;
      } else if (result.state === 'finished' && s.unfinishedTurn) {
        delete s.unfinishedTurn;
        dirty = true;
      }
    }
    if (dirty) scheduleSessionListRender();
  } catch (error) {
    console.warn('[unfinished-turn] scan failed:', error && error.message);
  } finally {
    _unfinishedTurnScanRunning = false;
  }
}
setTimeout(scanUnfinishedTurns, 20 * 1000);
setInterval(scanUnfinishedTurns, 5 * 60 * 1000);
// 一键续跑（2-2）：候选清单在主进程（main/resume-candidates-service.js，只提醒、点了才续）。这里管三件事：
// 把候选挂到会话对象上（侧栏「疑似停住」小标；挂在会话对象上，侧栏重绘签名自然带上它）；
// 点「续跑」：认领 → 休眠的先唤醒 → 经 session:send-prompt 提交闭环发续跑语 → 按结果收尾；
// 续跑或忽略都把同一会话 1-1 的「上轮未完成」一起确认掉（同一件事只提醒一种）。
let _resumeCards = [];
const _resumeAutoDismissed = new Set();
function applyResumeCandidates(cards) {
  if (Array.isArray(cards)) _resumeCards = cards;
  const byId = new Map();
  for (const c of _resumeCards) if (c && c.sessionId && !byId.has(c.sessionId)) byId.set(c.sessionId, { key: c.key, source: c.source, label: c.label || '', reason: c.reason || '', ...(c.autoAt && !c.claimedBy ? { auto: true } : {}) });
  let dirty = false;
  for (const s of sessions.values()) {
    const next = byId.get(s.id) || null;
    // 已归档的会话不再提醒续跑（与 1-1 同口径：不把归档的拽回来），悄悄忽略掉这条。
    if (next && !_resumeAutoDismissed.has(next.key) && sidebarArchiveController.loaded() && sidebarArchiveController.isArchived(s, { state: s.status === 'dormant' ? 'dorm' : 'idle', unread: false, now: Date.now(),
      folder: sidebarFoldersController?.folderOf ? sidebarFoldersController.folderOf(s) : null })) {
      _resumeAutoDismissed.add(next.key);
      void ipcRenderer.invoke('resume:dismiss', { key: next.key }).catch(() => {});
      continue;
    }
    if (JSON.stringify(s.resumeCandidate || null) === JSON.stringify(next)) continue;
    if (next) s.resumeCandidate = next; else delete s.resumeCandidate;
    dirty = true;
  }
  if (dirty) scheduleSessionListRender();
  // 自动续跑（W5）：带倒计时的卡交给调度器（已归档、悄悄忽略掉的不续）。
  try { _autoResume.scheduler.sync(_resumeCards.filter(c => c && !_resumeAutoDismissed.has(c.key))); } catch (error) { console.warn('[auto-resume] sync failed:', error && error.message); }
}
function acknowledgeUnfinishedFor(sessionId) {
  const s = sessions.get(sessionId);
  if (!s || !s.unfinishedTurn || s.unfinishedTurn.acknowledged) return;
  s.unfinishedTurn.acknowledged = true;
  rememberUnfinishedTurnAck(s.id, s.unfinishedTurn);
  scheduleSessionListRender();
}
// auto：自动续跑倒计时到点（或点了「现在续」）——把输入框有没有草稿带给主进程再核一次，发出后按自动续跑记次数。
// immediate：用户点了倒计时条上的「现在续」（显式确认，不等倒计时）。
async function runResumeCandidate(key, { auto = false, immediate = false } = {}) {
  // 会话已从侧栏删掉（含删掉的是最后一个会话，审查 r1 P1-3）：续不了，直接撤掉这条提醒。
  if (!sessions.has(String(key).split('|')[0])) {
    await ipcRenderer.invoke('resume:dismiss', { key }).catch(() => {});
    return { ok: false, message: '会话已关闭，这条提醒已撤掉' };
  }
  const draftPending = auto && hasUnsentDraft(String(key).split('|')[0]);
  const prep = await ipcRenderer.invoke('resume:prepare', auto ? { key, auto: true, draftPending, immediate } : { key });
  if (!prep || !prep.ok) {
    if (prep && prep.code === 'resolved') acknowledgeUnfinishedFor(String(key).split('|')[0]);
    return { ok: false, message: (prep && prep.message) || '续跑准备失败' };
  }
  const sessionId = prep.sessionId;
  let sent;
  try {
    const s = sessions.get(sessionId);
    if (s && s.status === 'dormant') await resumeDormantSession(sessionId);
    sent = await ipcRenderer.invoke('session:send-prompt', { sessionId, text: prep.text, clientSubmissionId: prep.clientSubmissionId, waitForCliReady: true });
  } catch (error) {
    sent = { ok: false, notSent: true, message: error && error.message };
  }
  const notSent = !sent || (sent.ok === false && sent.notSent === true);
  const why = (sent && sent.message) || ({ 'no-session': '会话的终端没在运行', 'bad-request': '请求不完整' })[sent && sent.error] || (sent && sent.error) || '原因不明';
  const failText = `没发出去：${why}，可以再点一次`;
  await ipcRenderer.invoke('resume:settle', { key, token: prep.token,
    result: { ok: !!(sent && sent.ok !== false), notSent, message: notSent ? failText : '', ...(auto ? { auto: true } : {}) } }).catch(() => {});
  if (notSent) return { ok: false, message: failText };
  acknowledgeUnfinishedFor(sessionId);
  return { ok: true, message: sent.unconfirmed ? '已发出「继续」，送达待确认' : '已发出「继续」' };
}
// 自动续跑倒计时（W5，renderer/auto-resume-countdown.js）：右下角一条「N 秒后自动续跑 · 原因」，可现在续、取消、对这个会话关掉。
// 这个会话有没有没发出去的草稿（审查 r1 P0-4）：内存里的、在屏输入框里的、本地存着还没加载进内存的（Hub 重启后没切过去的会话），
// 主进程草稿库那份由 prepare 自己查。
function hasUnsentDraft(sessionId) {
  if (String(floatingInputDrafts.get(sessionId) || '').trim()) return true;
  try {
    for (const box of document.querySelectorAll('.floating-input-bar')) {
      if (box.dataset.sessionId !== sessionId) continue;
      const input = box.querySelector('.floating-input-box');
      if (input && String(input.textContent || '').trim()) return true;
    }
  } catch { /* 读不到在屏输入框按没有 */ }
  for (const prefix of ['codex-native-draft:', 'hub.claude-native.draft.v1:', DEFERRED_RETURNED_PREFIX]) {
    try { if (String(localStorage.getItem(prefix + sessionId) || '').trim()) return true; } catch { /* 本地存储读不了按没有 */ }
  }
  try { if (String(require('./composer-codeagent-skills').readSkillDraft(localStorage, sessionId, sessions.get(sessionId))?.text || '').trim()) return true; } catch { /* 同上 */ }
  return false;
}
// 倒计时中用户在这个会话里打字 / 敲终端：本地立即撤掉倒计时并告诉主进程改回只提醒（审查 r1 P0-4）。
function cancelAutoResumeForTyping(sessionId) {
  try {
    if (!sessionId || !window.__hubAutoResume?.hasPendingFor(sessionId)) return;
    window.__hubAutoResume.dropSession(sessionId);
    void ipcRenderer.invoke('resume:cancel-session-auto', { sessionId }).catch(() => {});
  } catch { /* 只影响自动续跑 */ }
}
const _autoResume = (() => {
  const mod = require('./auto-resume-countdown');
  let bar = null;
  const scheduler = mod.createAutoResumeScheduler({
    run: (key, _card, opts = {}) => runResumeCandidate(key, { auto: true, immediate: !!opts.immediate }),
    onChange: () => { try { bar?.paint(); } catch { /* 只影响界面 */ } scheduleSessionListRender(); },
  });
  bar = mod.mountAutoResumeBar({ document, scheduler,
    onCancel: key => ipcRenderer.invoke('resume:cancel-auto', { key }),
    onSessionOff: sessionId => ipcRenderer.invoke('resume:set-session-auto', { sessionId, on: false }).then(r => {
      if (r && r.ok) showToast('这个会话断了只提醒；总开关在设置里搜「可选功能」', 'info', { sessionId });
    }) });
  return { scheduler, bar };
})();
window.__hubAutoResume = { view: () => _autoResume.scheduler.view(), recentlyResumed: id => _autoResume.scheduler.recentlyResumed(id),
  hasPendingFor: id => _autoResume.scheduler.hasPendingFor(id), dropSession: id => _autoResume.scheduler.dropSession(id),
  // 「这个会话不自动续」之后恢复（在跑一览续跑行上的按钮，审查 r1 P2-1）。
  setSessionAuto: (sessionId, on) => ipcRenderer.invoke('resume:set-session-auto', { sessionId, on: on !== false }) };
async function dismissResumeCandidate(key) {
  const r = await ipcRenderer.invoke('resume:dismiss', { key });
  if (r && r.ok) acknowledgeUnfinishedFor(String(key).split('|')[0]);
  return { ok: !!(r && r.ok), message: r && r.ok ? '已忽略这条提醒' : (r && r.message) || '' };
}
window.__hubResume = { run: runResumeCandidate, dismiss: dismissResumeCandidate, list: () => _resumeCards.slice() };
ipcRenderer.on('resume:changed', (_e, payload) => applyResumeCandidates(payload && payload.cards));
// 主进程 20 秒后才读上一个 Hub 的清单，这里稍晚取一次；之后每分钟按缓存重挂（会话被唤醒时对象会换新）。
setTimeout(() => { ipcRenderer.invoke('resume:list').then(r => applyResumeCandidates(r && r.cards)).catch(() => {}); }, 25 * 1000);
setInterval(() => applyResumeCandidates(), 60 * 1000);
// 只记数与样本（core/status-audit.js），不改任何状态；低开销模式下不做。看数字：node scripts/status-audit-report.js
async function auditSessionStatus() {
  try {
    if (lowOverheadStore.isEnabled()) return;
    const { familyOf } = require('../core/unfinished-turn.js');
    const items = [];
    for (const s of sessions.values()) {
      if (!s || s.status === 'dormant' || !familyOf(s.kind) || isNativeAgent(s)) continue;
      if (!s.transcriptPath && !(isCodeAgentKind(s.kind) && s.ccSessionId)) continue;
      const truth = getSessionRuntimeTruth(s);
      items.push({ id: s.id, kind: s.kind, title: s.title, transcriptPath: s.transcriptPath || '', ccSessionId: s.ccSessionId || '', cwd: s.cwd || '',
        codeagentConfigDir: s.codeagentConfigDir || '', codeagentPoolAccount: s.codeagentPoolAccount || '', shown: truth.state, source: truth.source });
    }
    if (items.length) await ipcRenderer.invoke('session:status-audit', { items });
  } catch (error) {
    console.warn('[status-audit] scan failed:', error && error.message);
  }
}
// 只在窗口看得见时对账（包5#1）：最小化、收托盘时定时器撤掉，不每分钟醒一次。
require('./visible-interval.js').visibleInterval(auditSessionStatus, 60 * 1000, { runOnShow: false, label: 'status-audit' });
// Even fully idle sessions age across minute/day and dormant-window boundaries.
// 窗口最小化、收托盘时不重画（见 real-visibility.js），回来时立刻补画一次。
require('./visible-interval.js').visibleInterval(scheduleSessionListRender, 60 * 1000, { runOnShow: false, label: 'sidebar-minute' });
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleSessionListRender(); });
function flashPromptLine(terminal, lineNumber) {
  const container = terminal.element && terminal.element.closest('.terminal-container');
  if (!container) return;
  const renderer = terminal._core._renderService;
  if (!renderer || !renderer.dimensions) return;
  const cellH = renderer.dimensions.css.cell.height;
  const viewY = terminal.buffer.active.viewportY;
  const padTop = parseFloat(getComputedStyle(container).paddingTop) || 0;
  const topPx = (lineNumber - viewY) * cellH + padTop;
  let highlight = container.querySelector('.prompt-highlight');
  if (!highlight) {
    highlight = document.createElement('div');
    highlight.className = 'prompt-highlight';
    container.appendChild(highlight);
  }
  highlight.style.top = topPx + 'px';
  highlight.style.height = cellH + 'px';
  highlight.style.display = 'block';
  highlight.style.animation = 'none';
  highlight.offsetHeight;
  highlight.style.animation = 'prompt-flash 0.8s ease-out forwards';
}

// Hub → Claude /rename uses the same serialized submission path as the composer.
// A busy session keeps only the latest name; completion rechecks its live state.
function syncRenameToClaude(sessionId, title) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session.runtimeBackend === 'claude-stream-json') {
    session._pendingRename = null;
    return;
  }
  const clean = String(title).replace(/[\r\n]/g, ' ').trim().slice(0, 80);
  if (!clean) return;
  session._pendingRename = clean;
  flushRenameToClaude(sessionId);
}

function flushRenameToClaude(sessionId) {
  const session = sessions.get(sessionId);
  if (!session?._pendingRename || session.runtimeBackend || session.status === 'dormant') return;
  if (['running', 'starting', 'waiting'].includes(getSessionRuntimeTruth(session).state)) return;
  const title = session._pendingRename;
  session._pendingRename = null;
  ipcRenderer.invoke('session:send-prompt', { sessionId, text: '/rename ' + title })
    .then(result => {
      if (!result?.ok || result.notSent) throw new Error(result?.message || 'CLI 未接受改名');
    })
    .catch(error => showPreviewNotice('Hub 名称已保存，CLI 名称未同步：' + error.message, 'error'));
}

// One commit path for title editing and sidebar renaming (including team leads).
const sessionRenamer = require('./session-renaming').createSessionRenamer({
  getSession: id => sessions.get(id), getMeeting: id => meetings[id], ipcRenderer,
  render: id => {
    renderSessionList();
    if (id === activeSessionId) {
      const title = toolbarCrumbEl?.querySelector('.terminal-title');
      if (title) title.textContent = sessions.get(id)?.title || '';
    }
    if (id === activeMeetingId) {
      const title = document.getElementById('mr-title');
      if (title) title.textContent = meetings[id]?.title || '';
    }
  },
  syncClaude: syncRenameToClaude,
  notify: (message, level = 'warning', options) => showToast(message, level, options),
});
window.__revealCreatedMeeting = id => sessionListRenderer.revealCreatedItem(id);
window.__renameHubSession = (id, title) => sessionRenamer.rename(id, title);
function requestSessionRename(id) {
  const target = meetings[id] || sessions.get(id);
  if (!target || target.readOnly) return;
  const isLead = window.__teamUi?.isLead(id);
  const member = !meetings[id] && !isLead && window.__teamUi?.memberInfo?.(id);
  return require('./name-editor').openNameEditor({
    document, title: meetings[id] ? '重命名群聊' : isLead ? '重命名负责人（团队）' : member && member.status !== 'dismissed' ? `重命名成员（${member.memberId}）` : '重命名会话',
    value: target.title, save: title => sessionRenamer.rename(id, title),
    notify: message => showToast(message, 'warning'),
  });
}

// --- Session selection ---
let sessionOpenIntent = 0;
let lastSidebarPick = null;
ipcRenderer.on('session-persistence-error', (_event, error) => {
  require('./ui-feedback').showHubAlert('会话信息未保存：' + error.message);
});
async function selectSession(id, opts = {}) {
  // 切会话或分屏切换前先在所有可见输入框仍挂屏时立即 flush 防抖中的草稿（含主屏与分屏右屏，修 #3324 / P0-2）。
  flushAllComposerDraftsNow();
  // 切走前先把当前会话排队的卡片重画做完（它的卡还挂在页面上）；目标会话的卡这时还没挂上，打开流程会整卡画最新的。
  if (activeSessionId && activeSessionId !== id) liveHookRerenders().flushGroup(activeSessionId);
  // 点开了这个会话：桌宠小圆点里它的「已完成」就拿掉（2026-11-09）。
  try { ipcRenderer.send('hub-pet:session-seen', String(id || '')); } catch (_) {}
  for (const bar of document.querySelectorAll('.floating-input-bar')) { bar._codeagentSkills?.close(); bar._slashPicker?.close(); bar.querySelector('.floating-input-box')?._matePicker?.close(); }
  window.hubWorkspaces?.close();
  if (!opts.splitBypass && sessionSplit?.routesSelection()) return sessionSplit.route(id, undefined, opts);
  sessionSplit?.usePrimary();
  const intent = ++sessionOpenIntent;
  if (opts.fromSidebar && !opts.inspectOnly) {
    lastSidebarPick = { id, intent, at: Date.now(), forceScrollBottom: !!opts.forceScrollBottom };
  }
  const reuseCardHistory = activeSessionId === id && !activeMeetingId && currentView === 'card'
    && terminalPanelEl.style.display !== 'none' && !terminalPanelEl.classList.contains('home-active');
  void savePreviewState({ nonBlocking: true });
  activeMeetingId = null;
  // Hiding the meeting DOM alone leaves meeting-room.js believing the room is
  // still active (pollers, draft state, and event guards keep running).  This
  // matters especially for avatar -> child-session navigation, but the same
  // lifecycle cleanup is required for every sidebar session switch.
  if (typeof MeetingRoom !== 'undefined'
      && typeof MeetingRoom.getActiveMeetingId === 'function'
      && MeetingRoom.getActiveMeetingId()
      && typeof MeetingRoom.closeMeetingPanel === 'function') {
    MeetingRoom.closeMeetingPanel();
  }
  if (window.__xresearchHide) window.__xresearchHide(); // 2026-07-23 投研面板互斥
  if (window.__studyHide) window.__studyHide(); // 2026-09-01 学习面板互斥
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__avatarHide?.(); window.__weclawHide?.(); window.__qingzhouHide?.(); window.__skillPlazaHide?.(); window.__communityHide?.(); window.__welinkBlackboardHide?.(); window.__teammatesHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.(); window.__webWorkspaceHide?.(); window.__annualBadgesHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__companyRoomsHide?.(); window.__profileHide?.();
  window.__rulesHide?.(); // 独立页面互斥
  window.__codeagentAccountsHide?.(); // Token 页同样让位：打开启动窗口时不收它，真进了会话 / 群聊才收
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
  setShellNavActive(null);
  const mrp = document.getElementById('meeting-room-panel');
  if (mrp) mrp.style.display = 'none';
  clearPreviewUI();
  const tp = document.getElementById('terminal-panel');
  if (tp) tp.style.display = '';

  const session = sessions.get(id);
  if (!session) return;
  const switching = activeSessionId !== id;
  if (switching && activeSessionId && currentView === 'card') {
    const previousOverlay = document.getElementById('msg-overlay');
    if (previousOverlay) {
      _cardOverlayFollowBottomBySession.set(activeSessionId, _isCardOverlayAtBottom(previousOverlay));
    }
  }
  const cachedBeforeSelect = terminalCache.get(id);
  const requestedBottomPin = opts && opts.forceScrollBottom === true;
  // 左侧栏的显式“跳到最新”适用于所有 CLI；Codex 仍保留首次打开自动置底，
  // 修复卡片视图里重复点击当前 Claude/Kimi 会话时请求被 kind 过滤掉的问题。
  const forceScrollBottom = requestedBottomPin
    || !!(isCodexKind(session.kind) && (!cachedBeforeSelect || !cachedBeforeSelect.opened));
  // 视图按会话记忆：先算出这个会话该用哪个视图，再决定要不要把焦点给终端
  // （卡片视图下抢终端焦点是错的）。
  const targetView = opts.inspectOnly ? 'pty' : selectionViewModeForSession(id, session);
  const shouldFocusTerminal = switching || targetView === 'pty';
  activeSessionId = id;
  turnCardRenderer.noteActiveSession();
  // showTerminal owns the history request (and the cached-view fast path).
  // Selecting a session must not start a second load through applyViewMode.
  applyViewMode(targetView, { remember: false, skipPreviousCardCapture: true });
  if (!opts.inspectOnly) setTimeout(() => restoreBackstageLayout(id), 0);
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  cardMultiSelectController.setVisible(currentView === 'card' && !!activeSessionId);
  paintSidebarActiveTarget({ sessionId: id });

  // Dormant session: clicking wakes it via resume-session IPC. Don't render
  // terminal now — session-created handler below will take over once PTY is up.
  // Still switch selection and paint a pending surface immediately so a real
  // CLI restart never looks like a dropped click.
  if (session.status === 'dormant') {
    if (opts.inspectOnly) return;
    // 正在原地改用终端方式、输入栏还留在屏上：主进程已经在换，再点一次侧栏只把光标放回去，不另起一次唤醒（15 秒还没换好就照常唤醒）。
    if (heldComposerOnScreen(id)) { if (!opts.keepFocus) focusSessionComposer(id); return; }
    // 账号用不了：只画历史卡片和只读条，不再尝试唤醒（每次都会被同一个原因拦下）。
    // 占位页上的「重试」：先清掉旧的账号锁再唤醒；仍是账号问题会重新上锁（移植审查 P1-3）。
    if (opts.resumeRetry) accountLockedSessions.delete(id);
    if (isAccountLocked(id, session)) {
      ipcRenderer.send('focus-session', { sessionId: null });
      if (!showDormantWakeCard(id, { focus: false })) showDormantResumePlaceholder(session, new Error(accountLockedSessions.get(id)));
      scheduleSessionListRender();
      return;
    }
    if (opts.resumeRetry) {
      // 防止按钮状态过期或连续点击；确认完成前不重置超时时钟。
      let retryStatus;
      try { retryStatus = await ipcRenderer.invoke('resume-session:status', id); } catch {}
      if (intent !== sessionOpenIntent || activeSessionId !== id) return;
      if (!retryStatus?.canRetry || _pendingDormantResumes.has(id)) {
        showDormantResumePlaceholder(session, null, { timedOut: true });
        return;
      }
    }
    // 重选侧栏保留原来的超时结果；只有显式重试才重新计时。
    if (dormantResumeWatch.isTimedOut(id) && !opts.resumeRetry) {
      const pending = _pendingDormantResumes.get(id);
      if (pending) pending.selectIntent = intent;
      showDormantResumePlaceholder(session, null, { timedOut: true });
      return;
    }
    dormantResumeWatch.start(id, { restart: opts.resumeRetry === true });
    // Paint navigation before the main process checks ownership. No CLI or
    // transcript is opened until that check succeeds; an occupied session
    // stays on the placeholder, and a newer selection cancels this intent.
    session._resumePending = true;
    session._openStatusIntent = intent;
    paintSidebarResumePending(id, true);
    ipcRenderer.send('focus-session', { sessionId: null });
    // 点开即可打字：占用检查要等主进程回话，期间先把历史卡片（只读磁盘记录，不起进程）和输入框画出来、光标进输入框；
    // 检查与唤醒的进展写在输入框上方的状态行，这期间发的话排队、唤醒后按序发出。画不了卡片（终端视图偏好、只读）才用整屏占位。
    // 唤醒已在路上（切走再切回、连点）时保留卡片上排队的气泡。
    wakeSurface.begin(id, _pendingDormantResumes.has(id) ? 'starting' : 'checking');
    const earlyCard = showDormantWakeCard(id, { keepOptimistic: _pendingDormantResumes.has(id), focus: !opts.keepFocus });
    if (!earlyCard) showDormantResumePlaceholder(session, null, { checking: true });
    scheduleSessionListRender();
    const clearChecking = () => {
      if (session._openStatusIntent !== intent) return;
      delete session._openStatusIntent;
      if (!_pendingDormantResumes.has(id)) session._resumePending = false;
      const current = sessions.get(id);
      if (current?._openStatusIntent === intent) {
        delete current._openStatusIntent;
        if (!_pendingDormantResumes.has(id)) current._resumePending = false;
      }
      paintSidebarResumePending(id, !!current?._resumePending);
      scheduleSessionListRender();
    };
    let opening;
    try { opening = await ipcRenderer.invoke('session:open-status', id, { reconcile: opts.resumeRetry === true }); }
    catch (error) { opening = { available: false, message: error.message || String(error) }; }
    // 只弹出面板（桌面整理、备忘等）不算走开，唤醒照常发起；同一会话又被点了一次（有更新的检查接手）时这次退出（第 6 轮核对）。
    const openStatusIntent = sessions.get(id)?._openStatusIntent ?? session._openStatusIntent;
    if (activeSessionId !== id || (intent !== sessionOpenIntent && (userLeftSession(id) || openStatusIntent !== intent))) {
      clearChecking();
      // 没有后继检查或唤醒接手时收掉这次的「检查中」，免得状态行一直挂着、发的话一直排队（排队的按没发出结算、原文放回）。
      if (!_pendingDormantResumes.has(id) && (activeSessionId !== id || !sessions.get(id)?._openStatusIntent)) wakeSurface.clear(id);
      return;
    }
    if (!opening?.available) {
      clearChecking();
      dormantResumeWatch.finish(id);
      wakeSurface.fail(id, new Error(opening?.message || '会话占用状态暂时无法确认'));
      // 卡片已画出时留在卡片上（状态行写原因并给「重试」，输入框里的字不丢）；否则照旧整屏报错。
      if (!earlyCard) showDormantResumePlaceholder(session, new Error(opening?.message || '会话占用状态暂时无法确认'));
      return;
    }
    // session-created may have completed an existing wake while this check
    // was in flight. Render that live session instead of leaving a placeholder
    // waiting for an event which has already arrived.
    if (sessions.get(id)?.status !== 'dormant') { clearChecking(); return selectSession(id, opts); }
    delete session._openStatusIntent;
    // A dormant row can still carry the last run's disconnect alert. Record it
    // as read before resume replaces the dormant object; otherwise the first
    // full-screen repaint can replay the old error without an acknowledgement
    // signature and put the session straight back under “运行异常”.
    const acknowledgedFailure = acknowledgeSessionFailureState(session, { render: false });
    if (acknowledgedFailure) schedulePersist();
    session._resumePending = !dormantResumeWatch.isTimedOut(id);
    paintSidebarResumePending(id, session._resumePending);
    ipcRenderer.send('focus-session', { sessionId: null });
    // 唤醒即可读、可打字：历史卡片和输入框已画出时留着，进程在后面起；画不了或已超时才用整屏占位。
    const wakeTimedOut = dormantResumeWatch.isTimedOut(id);
    const wakeCard = !wakeTimedOut && (earlyCard || showDormantWakeCard(id, { keepOptimistic: true, focus: !opts.keepFocus }));
    if (!wakeCard) showDormantResumePlaceholder(session, null, { timedOut: wakeTimedOut });
    scheduleSessionListRender();
    void startDormantWake(id, { ...opts, selectIntent: intent }, { wakeCard }).catch((error) => {
      // 卡片在时失败原因和「重试」写在状态行；没有卡片时整屏占位给原因和恢复按钮。过期请求不能打断新选择。
      // 账号用不了：startDormantWake 已换成卡片 + 只读条，这里不再盖整屏占位（移植审查 P1-2）。
      if (!wakeCard && !isAccountLocked(id) && activeSessionId === id && (intent === sessionOpenIntent || !userLeftSession(id)) && sessions.get(id)?.status === 'dormant') showDormantResumePlaceholder(session, error);
    });
    return;
  }
  // Reading a reply must not dismiss a still-pending request for input.
  clearSessionCompletedUnread(session);
  // 2026-08-27：「运行异常/断连」是一个**提醒**信号，用户点开看过就算处理过了。
  // 原来 clearSessionConnectionIssue 只在提交提问或回答完成时调用，所以只是点开
  // 看一眼的话，那条断连会一直挂在侧栏「运行异常」组里下不去。
  // 2026-08-28 补齐：只清 connectionIssue 不够 —— 断连同时把 runtimeTruth 打成了
  // RUNTIME_FAILED（终态），且 TUI 重绘会把同一段报错文本再喂一遍。要一起降级
  // 终态 + 记住已确认签名，提醒才真的只提醒一次。
  if (!opts.inspectOnly) acknowledgeSessionFailureState(session);
  ipcRenderer.send('focus-session', { sessionId: id });
  showTerminal(id, { focus: shouldFocusTerminal, forceScrollBottom, reuseCardHistory });
  for (const meeting of Object.values(meetings)) {
    if (meeting.subSessions?.includes(id)) markMeetingMemberRead(meeting.id, id);
  }
  scheduleSessionListRender();
  // Snapshot the current question signature as "read" AFTER showTerminal —
  // on first selection that's when cached.opened flips to true, and
  // getQuestionsSignature needs an opened buffer to read. Calling before
  // showTerminal always returned '' on first click, which then made the very
  // first AI reply after opening the session never bump unread.
  session.readSignature = getQuestionsSignature(id);
  // auto-focus 浮动输入框 — 与群聊 openMeeting (meeting-room.js IF-C2) 对称：
  //   点进 session 后用户可直接键盘输入，无需先点输入框。defer 50ms 让 xterm
  //   open + robustFit 的 rAF 链先跑完，避免被它抢焦点回去。
  setTimeout(() => {
    if (activeSessionId !== id) return; // 50ms 内用户又切走了
    if (sessionSplit && !sessionSplit.isPrimaryFocused()) return;
    if (opts.focusTerminal) { terminalCache.get(id)?.terminal.focus(); return; }
    const inputBox = document.querySelector('.terminal-panel .floating-input-box');
    if (inputBox && document.activeElement !== inputBox) {
      inputBox.focus();
      // caret 移到内容末尾（保留草稿 caret 体验）
      const sel = window.getSelection();
      if (sel) {
        const range = document.createRange();
        range.selectNodeContents(inputBox);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  }, 50);
  await restorePreviewForContext(`session:${id}`);
}

function setShellNavActive(value) {
  for (const [button, key] of [[btnHome, 'home'], [btnResearch, 'research']]) {
    if (!button) continue;
    const active = value === key;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
}

const launchCenter = createLaunchCenterController({
  document,
  ipcRenderer,
  openSessionModal: options => window.WorkspaceController.openNewSessionModal(options),
  closeSessionModal: () => window.WorkspaceController.closeNewSessionModal(),
  prepareGroupPanel: () => {
    const host = document.getElementById('launch-center-group-host');
    if (!host) throw new Error('launch-center-group-host missing');
    createMeetingByMode('group', {
      embedded: true,
      host,
      onCreated: () => launchCenter.close(),
    });
  },
  closeGroupPanel: () => {
    if (typeof window.closeMeetingCreateModal === 'function') window.closeMeetingCreateModal();
  },
  // CodeAgent 自带的 /resume 只列当前目录；这里改为 Hub 列出所有目录的记录（past-session-modals.js）。
  resumeSession: kind => kind === 'codeagent-resume'
    ? openResumeModal({ provider: 'codeagent' })
    : ipcRenderer.invoke('create-session', kind),
});
// 启动中心里的下拉：选项列表画在控件正下方，不用系统弹层（公司电脑窗口缩放比例错位时系统弹层会跑到窗口中间，见该模块注释）。
try { require('./launch-select-popover.js').installSelectPopover({ document, window, root: document.getElementById('new-session-menu') }); }
catch (error) { console.warn('[launch-center] 页面内下拉未启用：', error && error.message); }
window.LaunchCenter = launchCenter;
// 启动中心「负责人」下拉：新建会话可挂到负责人名下当成员（renderer/launch-center-lead-picker.js）。
try { window.LaunchLeadPicker = require('./launch-center-lead-picker.js').createLaunchLeadPicker({ document, ipcRenderer, notify: (message, level) => showToast(message, level) }); }
catch (error) { console.warn('[launch-center] 负责人下拉未启用：', error && error.message); }
// 启动中心「侧栏目录」：新建会话时就选好放进侧栏哪个目录（renderer/launch-folder-picker.js，#1824）。
try { window.LaunchFolderPicker = require('./launch-folder-picker.js').createLaunchFolderPicker({ document, folders: sidebarFoldersController, notify: (message, level) => showToast(message, level) }); }
catch (error) { console.warn('[launch-center] 侧栏目录下拉未启用：', error && error.message); }
// 启动中心「新建会话」F1 终版布局（renderer/launch-f1.js，2026-12-09）：左右分栏、快速启动、最近配置、连接管理。
try { require('./launch-f1.js').installLaunchF1({ document, window, ipcRenderer, launchCenter, toast: (message, level) => showToast(message, level) }); }
catch (error) { console.warn('[launch-center] F1 布局未启用：', error && error.message); (window.__f1Errors = window.__f1Errors || []).push('install: ' + (error && error.message)); }

// 会话栏「新建会话」右边的三个快捷启动图标（renderer/sidebar-quick-launch.js，2026-12-22）。
try {
  require('./sidebar-quick-launch.js').installSidebarQuickLaunch({ document, window, toast: (message, level) => showToast(message, level),
    allowed: kind => { const b = document.querySelector(`#new-session-menu .new-session-option[data-kind="${CSS.escape(kind)}"]`); return require('./quick-launch-rank').editionAllows(kind) && !!b && !b.hidden && b.style.display !== 'none'; } });
} catch (error) { console.warn('[launch-center] 快捷启动未启用：', error && error.message); }

// --- Unified launch center ---
btnNew.addEventListener('click', () => launchCenter.open('session'));
document.getElementById('btn-new-more').addEventListener('click', () => launchCenter.open('session'));
document.getElementById('acp-settings-open')?.addEventListener('click', () => {
  require('./acp-settings').openAcpSettings({ document, invoke:(...args)=>ipcRenderer.invoke(...args) })
    .catch(error => showToast('ACP 配置未打开：' + error.message, 'error')); // D39：不弹模态
});

// 启动中心之上的弹窗（安装说明等）里的点击和 Esc 只归那层弹窗，不连带关掉启动中心（launch-center-controller.js eventFromLayerAbove）。
const { eventFromLayerAbove } = require('./launch-center-controller.js');
document.addEventListener('mousedown', (e) => {
  if (eventFromLayerAbove(e, wrapperEl, document)) return;
  if (!wrapperEl.contains(e.target) && menuEl.style.display !== 'none') launchCenter.close();
});

// v1.5.1：弹窗升级为居中 modal 后，遮罩(::before)铺满 viewport，
// 点击遮罩区会落到弹窗元素本身（e.target === menuEl）→ 关闭。
// 点击内部 option/按钮 → e.target 是子元素，不关闭。
menuEl.addEventListener('mousedown', (e) => {
  if (e.target === menuEl) launchCenter.close();
});

// ESC 关闭任意打开的侧栏 modal
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (eventFromLayerAbove(e, wrapperEl, document)) return;
  if (menuEl && menuEl.style.display !== 'none') launchCenter.close();
});

// --- Launcher (启动面板 v0.8.3 · 三精灵海报) ---
// 主 CTA 召集 AI 群聊;底部超链接 1v1 单聊(走 create-session)。
// 静态 DOM,无最近会话,无磁盘 IO,无 IPC 启动开销。
for (const cta of document.querySelectorAll('.launcher-cta')) {
  cta.addEventListener('click', () => {
    if (cta.dataset.launcherAction === 'group') {
      createMeetingByMode('group');
    }
  });
}
for (const link of document.querySelectorAll('.launcher-link')) {
  link.addEventListener('click', () => {
    const kind = link.dataset.launcherKind;
    if (kind) launchCenter.open('session', { kind });
  });
}

// --- Meeting buttons ---
if (btnHome) {
  btnHome.addEventListener('click', () => escapeToHome());
}
// --- Create Meeting ---
function createMeetingByMode(mode, options = {}) {
  if (typeof window.openMeetingCreateModal === 'function') {
    window.openMeetingCreateModal('group', options);
  } else {
    console.error('[createMeetingByMode] meeting-create-modal not loaded');
  }
}

// --- Resume/search past session modals ---
function normalizeSearchHitPath(value) {
  if (!value) return '';
  try { return path.resolve(String(value)).replace(/\\/g, '/').toLowerCase(); }
  catch { return String(value).replace(/\\/g, '/').toLowerCase(); }
}

function findExistingSessionForSearchHit(hit) {
  if (!hit) return null;
  if (hit.hubSessionId && sessions.has(hit.hubSessionId)) return sessions.get(hit.hubSessionId);
  if (!hit.nativeSessionId) return null;
  const matches = [];
  for (const session of sessions.values()) {
    if (!session || session.meetingId) continue;
    if (hit.nativeFamily === 'claude' && session.ccSessionId === hit.nativeSessionId) matches.push(session);
    if (hit.nativeFamily === 'codex' && session.codexSid === hit.nativeSessionId) {
      const hitRoot = normalizeSearchHitPath(hit.codexSessionsRoot);
      const sessionRoot = normalizeSearchHitPath(session.codexSessionsRoot);
      if (!hitRoot || !sessionRoot || hitRoot === sessionRoot) matches.push(session);
    }
  }
  matches.sort((a, b) => {
    const aLive = a.status !== 'dormant' ? 1 : 0;
    const bLive = b.status !== 'dormant' ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;
    const bAt = Number(b.lastCompletedAt || b.lastMessageTime || b.updatedAt || 0);
    const aAt = Number(a.lastCompletedAt || a.lastMessageTime || a.updatedAt || 0);
    return bAt - aAt;
  });
  return matches[0] || null;
}

async function waitForRendererSession(sessionId, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const session = sessions.get(sessionId);
    if (session) return session;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return sessions.get(sessionId) || null;
}

// 昨日之我跳转定位（2026-12-14）：只滚到命中的那张卡片并闪框，不再往页面里插一段命中原文。
// 命中在首屏卡片之外（更早的历史）时，按需补载更早的卡片再定位；按事件 id 找不到（命中来自同一会话
// 换号/恢复前的旧记录）就按原话文字找卡片；都找不到只在右下角提示一句。
function searchHitCardText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}
function findSearchHitCard(overlay, hit, text, { byText = true } = {}) {
  const eventId = hit && hit.bestMatch && hit.bestMatch.eventId;
  if (eventId && eventId !== 'title') {
    let card = null;
    try { card = overlay.querySelector(`.turn-card[data-turn-id="${CSS.escape(String(eventId))}"]`); } catch {}
    // Claude history exposes each assistant message under the parser's display
    // ID, while the search index retains the underlying transcript entry ID.
    if (!card && hit.nativeFamily === 'claude') {
      try { card = overlay.querySelector(`.turn-card[data-turn-id="${CSS.escape('claude-message-' + String(eventId))}"]`); } catch {}
    }
    if (card) return card;
  }
  if (!byText) return null;
  const needle = searchHitCardText(text).slice(0, 48);
  if (needle.length < 6) return null;
  return [...overlay.querySelectorAll('.turn-card')].find(card => searchHitCardText(card.textContent).includes(needle)) || null;
}

let searchFocusSeq = 0;
async function focusOrdinarySearchHit(hit, preview, targetId = activeSessionId, focusSeq = ++searchFocusSeq, query = '') {
  const overlay = document.getElementById('msg-overlay');
  // 打开途中用户切到了别的会话：不在别的会话里补载、定位或提示（审查 P1-4）。
  if (!overlay || targetId !== activeSessionId) return false;
  const match = preview && Array.isArray(preview.context)
    ? (preview.context.find(item => item && item.isMatch) || preview.context[0])
    : null;
  const text = match && match.text || hit && hit.bestMatch && hit.bestMatch.text || '';
  const eventId = hit && hit.bestMatch && hit.bestMatch.eventId;
  const sid = targetId;
  // 先按事件 id 精确找，必要时补载更早的卡片；补载到头仍没有，才按原话文字找（审查 P1-3：同样的话近处也有时，文字匹配会抢先定位错）。
  let card = findSearchHitCard(overlay, hit, text, { byText: false });
  // 每次把窗口放大 4 倍（8→32→128→512→2048→8192 张），最多 6 次；切走会话、补载没有进展就停（审查 P2-2）。
  for (let round = 0; !card && eventId && eventId !== 'title' && round < 6; round += 1) {
    const state = cardHistoryPager.get(sid);
    if (!state.more || sid !== activeSessionId) break;
    const before = state.limit;
    await cardHistoryPager.more(sid, overlay, Math.max(state.limit * 4, state.limit + cardHistoryPager.PAGE_CARDS));
    if (sid !== activeSessionId || focusSeq !== searchFocusSeq) return false;
    card = findSearchHitCard(overlay, hit, text, { byText: false });
    if (!card && cardHistoryPager.get(sid).limit <= before) break;
  }
  if (sid !== activeSessionId || focusSeq !== searchFocusSeq) return false;
  // 只有整段历史都已载入、按事件 id 仍找不到时才按文字找；还没载完（达到上限、补载失败）就不猜（复审第 5 条）。
  if (!card && !cardHistoryPager.get(sid).more) card = findSearchHitCard(overlay, hit, text);
  if (card) {
    cardFollowScroll.pause();
    // 只知道命中在这张卡里：收起的几段和折起的详情都摊开，免得只看到卡片外框闪一下。
    require('./card-stage-rollup').reveal(card);
    card.querySelectorAll('details.brief-detail').forEach(details => { details.open = true; });
    // 长卡超过一屏时滚到卡片中间看不到命中处：先找写着这句话的那一段，找不到再按整张卡定位。
    const { findHitSpot, BLOCKS } = require('./search-hit-spot');
    const spot = findHitSpot([...(card.querySelector('.turn-body')?.querySelectorAll(BLOCKS) || [])].filter(node => node.getClientRects().length),
      hit?.bestMatch?.text || text, query);
    card.classList.remove('global-search-focus');
    void card.offsetWidth;
    card.classList.add('global-search-focus');
    (spot || card).scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => { if (card.isConnected) card.classList.remove('global-search-focus'); }, 2400);
    return true;
  }
  if (!eventId || eventId === 'title' || hit?.bestMatch?.scope === 'title') return false;
  require('./ui-feedback').showHubNotice({ key: 'search-hit-not-found', level: 'info', title: '没找到原话所在的卡片', text: '会话已打开；这句可能在更早的记录里，可以往上翻或用 Ctrl+F 找。' });
  return false;
}

async function createSessionFromSearchHit(hit) {
  const { resumeRequestForSearchHit } = require('./search-hit-resume');
  let codeagentModel;
  if (hit && hit.provider === 'codeagent') {
    // 与启动中心「恢复会话」→ CodeAgent 相同：用「设为默认」的 CodeAgent 模型，没设就由 Hub 用默认模型。
    try { codeagentModel = ((await ipcRenderer.invoke('get-hub-config')) || {}).defaultModels?.codeagent || undefined; } catch { codeagentModel = undefined; }
  }
  const request = resumeRequestForSearchHit(hit, { codeagentModel });
  if (!request) return null;
  return ipcRenderer.invoke('create-session', request);
}

// 唤醒、搜索打开期间用户是不是真的走开了：当前已不是这个会话，或主页、团队页、工具整页盖在上面。
// 只弹出面板（桌面整理、备忘、记忆等）不算，会话照常在底下醒来（第 5 轮核对：只看打开序号会把面板误判成走开，卡在唤醒占位）。
function userLeftSession(id) {
  return activeSessionId !== id || document.body.classList.contains('team-page-open')
    || !!terminalPanelEl?.classList.contains('home-active') || coveringPageOpen();
}
// 盖住会话区的整页（定时、远程、群聊、投研……）。备忘、资源与回顾、账号是叠在上面的面板，关掉就回到会话，不算走开（第 6 轮核对）。
function coveringPageOpen() {
  if (!currentAppToolbarView()) return false;
  return !['memo-panel', 'hub-workspace', 'account-page'].some(panelId => panelIsVisible(document.getElementById(panelId)));
}
async function openGlobalSearchHit(hit, opts = {}) {
  // 搜索打开的序号从这里起，贯穿整条异步链：再次打开或切走后，旧的这次不再动界面（复审第 6 条）。
  const navSeq = ++searchFocusSeq;
  // 这次搜索打开本身也算一次新的打开：前一次还在唤醒的搜索打开或侧栏唤醒随之作废（第 3 轮审查：连续搜开两个休眠会话）。
  const intentAtStart = ++sessionOpenIntent;
  // 唤醒、登记期间用户又点了别的会话或又搜了一次：这次不再切会话（移植审查 P0：否则唤醒完会把人拉回来，接着打字会发错会话）。
  // 打开序号变了还不一定是用户走开：会话醒来时内部会再选它一次（序号也加一）。只有当前已不是它、或团队页、主页、工具页盖在上面，
  // 才算走开（第 4 轮审查：刚点开休眠会话就搜里面的话，原先会被自己判作废、不定位到原话）。
  const superseded = () => navSeq !== searchFocusSeq || (sessionOpenIntent !== intentAtStart && userLeftSession(target?.id));
  if (!hit) return null;
  if (hit.provider === 'meeting' || hit.meetingId) {
    const meetingId = hit.meetingId;
    if (!meetingId || !meetings[meetingId]) throw new Error('群聊记录已不存在');
    await selectMeeting(meetingId, { forceScrollBottom: false, wakeDormantMembers: false }); // 只是回看搜索命中，不顺带拉起休眠成员
    // 群聊页没加载出来（包5#3）：提示条上已有原因和重试，这里不再当作打开成功去改活动时间。
    if (!meetingRoomReady()) throw new Error('群聊页面没加载出来，点提示条上的「重试」再试一次');
    const openedAt = Date.now();
    const saved = await ipcRenderer.invoke('update-meeting-sync', { meetingId, fields: { lastMessageTime: openedAt } });
    if (!saved) throw new Error('群聊已打开，但侧栏活动时间保存失败');
    meetings[meetingId].lastMessageTime = openedAt;
    schedulePersist();
    sessionListRenderer.revealSearchItem(meetingId);
    if (opts.focus && typeof MeetingRoom !== 'undefined' && typeof MeetingRoom.focusSearchHit === 'function') {
      const target = opts.preview && Array.isArray(opts.preview.context)
        ? (opts.preview.context.find(item => item && item.isMatch) || opts.preview.context[0])
        : null;
      requestAnimationFrame(() => MeetingRoom.focusSearchHit({
        eventId: hit.bestMatch && hit.bestMatch.eventId,
        text: target && target.text || hit.bestMatch && hit.bestMatch.text || '',
      }));
    }
    return { type: 'meeting', id: meetingId };
  }

  let target = findExistingSessionForSearchHit(hit);
  if (target && target.status === 'dormant' && !isAccountLocked(target.id, target)) {
    // 账号用不了（会员到期等）不再整个打不开：记下原因，下面按只读打开，照样定位到命中的那张卡片。
    try { await resumeDormantSession(target.id, { forceScrollBottom: false, selectIntent: intentAtStart }); }
    catch (error) { if (!lockSessionForAccount(target.id, error)) throw error; }
    target = sessions.get(target.id) || target;
  }
  if (!target) {
    const created = await createSessionFromSearchHit(hit);
    if (!created || !created.id) throw new Error('无法恢复这个原生会话');
    target = await waitForRendererSession(created.id) || created;
  }
  if (!target || !target.id) throw new Error('会话记录已不存在');
  if (superseded()) return { type: 'session', id: target.id, superseded: true };
  await selectSession(target.id, { forceScrollBottom: !opts.focus });
  // 只读打开（账号用不了、没唤醒）的会话主进程里没有活的记录，不记「刚打开」，侧栏时间也不动。
  const readOnlyOpen = isAccountLocked(target.id);
  const recorded = readOnlyOpen ? { ok: true, at: 0 } : await ipcRenderer.invoke('session:record-history-open', { sessionId: target.id });
  if (!recorded?.ok) throw new Error(recorded?.message || '会话已打开，但侧栏活动时间保存失败');
  const openedSession = sessions.get(target.id);
  if (openedSession) {
    openedSession.lastMessageTime = Math.max(openedSession.lastMessageTime || 0, recorded.at);
    openedSession.hiddenFromSidebar = false;
  }
  // 群聊成员仍从原群聊入口进入，避免复制成一个普通会话。
  const parentId = openedSession?.meetingId || Object.values(meetings).find(m => m.subSessions?.includes(target.id))?.id;
  if (parentId && meetings[parentId] && !readOnlyOpen) {
    const saved = await ipcRenderer.invoke('update-meeting-sync', { meetingId: parentId, fields: { lastMessageTime: recorded.at } });
    if (!saved) throw new Error('会话已打开，但所属群聊的活动时间保存失败');
    meetings[parentId].lastMessageTime = recorded.at;
  }
  schedulePersist();
  sessionListRenderer.revealSearchItem(parentId || target.id, target.id);

  if (opts.focus) {
    if (activeSessionId !== target.id || navSeq !== searchFocusSeq) return { type: 'session', id: target.id };
    // 搜索命中要在卡片视图里看，但这是导航副作用而非用户的视图偏好，不写记忆。
    // 停掉「定位到最新提问」：这次要看的是搜索命中，不让定位或补载在命中后把视图拉走。
    cardFollowScroll.pause();
    applyViewMode('card', { remember: false });
    const loaded = await loadSessionHistoryToOverlay(target.id, { forceScrollBottom: false });
    if (activeSessionId !== target.id || navSeq !== searchFocusSeq) return { type: 'session', id: target.id };
    if (loaded && loaded.mounted > 0) _cardHistoryHydratedSid = target.id;
    await focusOrdinarySearchHit(hit, opts.preview, target.id, navSeq, opts.query);
  }
  return { type: 'session', id: target.id };
}

// 侧栏这些标题（会话 + 群聊）本来就在内存里，一共约 10KB。交给搜索弹窗做
// 「输入即出」的即时层，不走 IPC、不等 SQLite 全文索引 —— 见 core/title-index.js。
// hubSessionId / meetingId 必须带上：openGlobalSearchHit 靠它们找回真正的会话。
function collectLocalSearchTitles() {
  const out = [];
  for (const session of sessions.values()) {
    // 渲染层的会话对象用的是 `id`（`hubId` 只是落盘时的字段名，见 :6090 的 hubId: s.id）。
    if (!session || !session.id || session.hiddenFromSidebar) continue;
    if (session.meetingId) continue;              // 群聊子会话挂在群聊下面，不单列
    if (session.purpose === 'xresearch-research') continue;
    const kind = String(session.kind || '');
    const provider = isClaudeFamily(kind) ? 'claude'
      : isCodexKind(kind) ? 'codex'
        : kind.startsWith('deepseek') ? 'deepseek' : 'claude';
    out.push({
      key: `live-session:${session.id}`,
      hubSessionId: session.id,
      title: session.title,
      provider,
      kind,
      cwd: session.cwd || null,
      projectLabel: session.workspaceLabel || null,
      updatedAt: Number(session.lastMessageTime || session.lastCompletedAt || session.updatedAt || 0) || 0,
    });
  }
  for (const meeting of Object.values(meetings || {})) {
    if (!meeting || !meeting.id) continue;
    out.push({
      key: `live-meeting:${meeting.id}`,
      meetingId: meeting.id,
      title: meeting.title,
      provider: 'meeting',
      kind: 'meeting',
      cwd: meeting.workspace || null,
      projectLabel: meeting.workspaceLabel || null,
      updatedAt: Number(meeting.lastMessageTime || meeting.lastCompletedAt || meeting.createdAt || 0) || 0,
    });
  }
  return out;
}

const pastSessionModals = createPastSessionModals({
  document,
  window,
  ipcRenderer,
  clipboard,
  escapeHtml,
  getSessions: () => sessions,
  getLocalTitles: collectLocalSearchTitles,
  selectSession: (sessionId, opts) => selectSession(sessionId, opts),
  openSearchHit: (hit, opts) => openGlobalSearchHit(hit, opts),
  searchCardRenderer: turnCardRenderer,
  openSearchPath: (filePath, opts) => openPathInHub(filePath, { ...opts, throwOnError: true }),
});
const { openResumeModal, openSearchModal } = pastSessionModals;
// 启动中心「恢复会话」页 F4 终版（renderer/launch-f4-resume.js，2026-12-10）。
try { require('./launch-f4-resume.js').installLaunchF4Resume({ document, window, ipcRenderer, pastSessions: pastSessionModals, launchCenter }); }
catch (error) { console.warn('[launch-center] 恢复会话 F4 未启用：', error && error.message); }
// One ordinary click opens HTTP(S), file:// and local paths through the same
// Hub provider used by card view. Relative paths are resolved against the
// owning session cwd. Previewable files and directories stay inside Hub;
// unsupported file formats continue to use their system application.
//
async function openPathInHub(filePath, opts = {}) {
  const fail = (message, target, detail) => {
    const error = new Error(detail ? `${message}：${detail}` : message);
    console.warn('[hub] path open failed:', target || filePath, '->', error.message);
    if (typeof showPreviewNotice === 'function') showPreviewNotice(error.message, 'error');
    if (opts.throwOnError) throw error;
    return { ok: false, path: target || null, error: error.message };
  };
  const cwd = opts.cwd || null;
  const previewOptions = {
    pinned: opts.pinned === true,
    preview: opts.pinned === true ? false : opts.preview !== false,
  };
  if (typeof opts.fullscreen === 'boolean') previewOptions.fullscreen = opts.fullscreen;
  const raw = _cleanPathCandidate(filePath);
  if (!raw) return fail('路径为空或无法识别', null);
  if (/^https?:\/\//i.test(raw)) {
    await openPreviewPanel(raw, previewOptions);
    return { ok: true, path: raw, type: 'preview' };
  }
  const fullPath = require('./path-candidates').resolveLiteralLocalPath(filePath, cwd)
    || _normalizeLocalPathForOpen(raw, cwd, opts.requireExistsForRel !== false);
  if (!fullPath) return fail('路径不存在或无法解析', raw);
  // A share path is checked off the main thread: an unreachable server would
  // otherwise freeze the window until the SMB timeout on a single click.
  if (await _isDirectoryPathAsync(fullPath)) {
    const manager = fileManagerPanel || window.FileManagerPanel;
    if (!manager || typeof manager.openDirectory !== 'function') {
      return fail('文件管理尚未就绪', fullPath);
    }
    const activeContext = typeof getActiveFileManagerContext === 'function'
      ? getActiveFileManagerContext()
      : null;
    const requestedRoot = cwd || (activeContext && activeContext.cwd) || fullPath;
    const context = {
      cwd: requestedRoot,
      label: opts.workspaceLabel
        || (activeContext && normalizeSearchHitPath(activeContext.cwd) === normalizeSearchHitPath(requestedRoot)
          ? activeContext.label
          : ''),
    };
    let opened;
    try { opened = await manager.openDirectory(fullPath, context); }
    catch (error) { return fail('文件管理打开失败', fullPath, String(error && error.message || error)); }
    if (!opened || opened.ok !== true) {
      return fail('文件管理打开失败', fullPath, opened && opened.error);
    }
    return { ok: true, path: fullPath, root: opened.root || fullPath, type: 'file-manager' };
  }
  if (PREVIEW_PATH_RE.test(fullPath)) {
    await openPreviewPanel(fullPath, previewOptions);
    return { ok: true, path: fullPath, type: 'preview' };
  }
  if (!(await require('./executable-path').confirmIfExecutable(fullPath))) return { ok: false, path: fullPath, cancelled: true };
  let err;
  try { err = await ipcRenderer.invoke('open-path', fullPath); }
  catch (error) { return fail('文件打开失败', fullPath, String(error && error.message || error)); }
  if (err) return fail('文件打开失败', fullPath, err);
  return { ok: true, path: fullPath, type: 'external' };
}
window.openPathInHub = openPathInHub;

window.collectPathCandidates = collectPathCandidates;

function getSessionCwd(sessionId) {
  try { return (sessions.get(sessionId) || {}).cwd || null; } catch { return null; }
}

function getActivePreviewCwd() {
  const focusedId = getFocusedSessionId();
  if (focusedId) return getSessionCwd(focusedId);
  const meeting = activeMeetingId ? meetings[activeMeetingId] : null;
  const subSessions = meeting && Array.isArray(meeting.subSessions) ? meeting.subSessions : [];
  for (const sessionId of subSessions) {
    const cwd = getSessionCwd(sessionId);
    if (cwd) return cwd;
  }
  return null;
}

const registerLocalPathLinks = createTerminalLinkRegistrar({
  getCwd: getSessionCwd,
  openPathInHub: (target, opts) => openPathInHub(target, { ...opts, throwOnError: true }),
  onError: message => showPreviewNotice(message, 'error'),
  // 终端链接识别超时记进 window-events.log：只记会话、读了几行、耗时，不记终端内容。
  onScanBudgetExceeded: detail => {
    try { ipcRenderer.send('hub:page-window-event', { event: 'terminal-link-budget', ...detail }); } catch {}
  },
  onContextMenu: (rawPath, x, y) => {
    // pathLinkContextMenu is initialized later in this file; callback body
    // runs only when user right-clicks, by then it's been assigned.
    if (typeof pathLinkContextMenu !== 'undefined' && pathLinkContextMenu) {
      pathLinkContextMenu.open(rawPath, x, y);
    }
  },
});

// Strip artifacts we ourselves injected into the user's prompt before
// forming the sidebar preview. Today that's just clipboard-image paths:
// Ctrl+V on an image calls save-clipboard-image and pastes the resulting
// absolute path into the terminal, so CC's transcript records the path
// immediately before the user's typed text. Without this the 60-char
// preview is pure path and the real question is truncated away.
function buildPreviewFromUserMessage(raw) {
  // 助理前台的提问外面包着 Hub 资料信封（JSON）：侧栏、回复提醒和桌宠只显示用户原话（2026-11-20）。
  const plain = require('../core/assistant-context-display').assistantContextPlainText(String(raw));
  let clean = String(plain).replace(HUB_IMG_PATH_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > 60 ? clean.substring(0, 58) + '…' : clean;
}

// --- File Preview Panel ---
function refitActiveTerminalFromPreview() {
  const sid = activeSessionId;
  if (!sid) return;
  const cached = terminalCache.get(sid);
  if (!cached || !cached.opened) return;
  requestAnimationFrame(() => {
    if (!cached.container.offsetWidth) return;
    fitAndResizeTerminal(sid, cached, { force: true });
  });
}

const previewClipboard = process.env.CLAUDE_HUB_E2E === '1'
    && process.env.CLAUDE_HUB_E2E_FAKE_CLIPBOARD === '1'
  ? {
      writeText(value) {
        window.__hubE2EPreviewClipboardText = String(value);
      },
    }
  : clipboard;
const previewReturnScroll = createPreviewReturnScroll();
function previewConversationOverlay(key) {
  if (String(key).startsWith('meeting:')) return document.querySelector('#meeting-room-panel .mr-gc-messages');
  return sessionSplit?.isSecondaryFocused() ? sessionSplit.secondary().overlay : document.getElementById('msg-overlay');
}
// 回到对话时照常跟随最新的，顺带补上「预览期间跑完、超过一屏的回复停在开头」。
function returnFromPreview(key) {
  const sid = String(key).startsWith('session:') ? String(key).slice('session:'.length) : null;
  const nextFrame = fn => requestAnimationFrame(fn);
  previewReturnScroll.back(key, previewConversationOverlay(key), {
    requestFrame: nextFrame, onFollow: sid ? () => replyReturnAnchor.applySoon(sid, nextFrame) : undefined,
  });
}
const previewPanel = createPreviewPanelController({
  document,
  onBeforeOpen: () => sessionImmersive?.exit(),
  ipcRenderer,
  shell,
  clipboard: previewClipboard,
  copyText: previewClipboard === clipboard ? (text, options) => clipboardController.copyText(text, options) : null,
  fs,
  marked,
  DOMPurify,
  cardMedia: turnCardRenderer._cardMedia,
  getActiveSessionId: getFocusedSessionId,
  getActiveMeetingId: () => activeMeetingId,
  getActiveCwd: getActivePreviewCwd,
  openPath: (filePath, openOptions = {}) => openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
    throwOnError: true,
    ...openOptions,
  }),
  refitActiveTerminal: refitActiveTerminalFromPreview,
  onLeaveConversation: (key) => previewReturnScroll.leave(key, previewConversationOverlay(key)),
  // 全屏切回分屏：对话区重新露出，回到进入预览前的位置。
  onConversationShown: (key) => returnFromPreview(key),
  onReturnToConversation: (key, { sourceWasHidden = true } = {}) => {
    // 关掉全屏预览：回到点开预览前的位置（原本在底部跟随的照旧跟随，往上翻着看的停回原处）。
    // 关掉半窗预览：对话一直可见、用户可能已经滚过，不动它的位置。
    if (sourceWasHidden) returnFromPreview(key); else previewReturnScroll.forget(key);
    if (!key.startsWith('session:')) return;
    const sid = key.slice('session:'.length);
    const cached = terminalCache.get(sid);
    if (cached) {
      cached._codexFollowBottom = true;
      cached._codexUserScrollIntentUntil = 0;
      pinTerminalViewportToBottom(cached);
      scheduleCodexBottomPin(sid, cached);
    }
  },
  onCopyFeedback: feedback => clipboardController.showFeedback(feedback),
  onSelectionContextMenu: (text, x, y) => cardSelectionContextMenu.open(text, x, y),
});
const {
  openPreviewPanel,
  closePreviewPanel,
  savePreviewState,
  clearPreviewUI,
  restorePreviewForContext,
  openQuickOpen: openPreviewQuickOpen,
  dropPreviewContext,
  showPreviewNotice,
} = previewPanel;
// P0.6+: 暴露给 meeting-room.js 的"📖 记忆"按钮使用
window.openPreviewPanel = openPreviewPanel;
window.openPreviewQuickOpen = openPreviewQuickOpen;

function sessionFilesContext(session) {
  return {
    cwd: session.cwd || '', label: session.workspaceLabel || '',
    sessionStartedAt: Number(session.spawnedAt) || 0,
    sessionId: session.id, recentArtifacts: session.recentArtifacts,
  };
}

function getActiveFileManagerContext() {
  const focusedId = getFocusedSessionId();
  if (focusedId) {
    const session = sessions.get(focusedId);
    return session ? sessionFilesContext(session) : null;
  }
  const meeting = activeMeetingId ? meetings[activeMeetingId] : null;
  if (!meeting) return null;
  return {
    cwd: meeting.workspace || getActivePreviewCwd() || '',
    label: meeting.workspaceLabel || '',
  };
}

function addFilePathsToConversation(paths, targetId) {
  const id = targetId || getFocusedSessionId();
  if (!id) {
    if (window.MeetingRoom?.appendFilePaths) return window.MeetingRoom.appendFilePaths(paths);
    throw new Error('请先打开一个会话');
  }
  const bar = [...document.querySelectorAll('.floating-input-bar')].find(node => node.dataset.sessionId === id);
  const box = bar?.querySelector('.floating-input-box');
  if (!box || sessions.get(id)?.readOnly || box.getAttribute('contenteditable') === 'false') throw new Error('目标会话输入框不可用，请先打开会话');
  const current = readContenteditablePlainText(box);
  replaceContenteditableText(box, `${current}${current.trim() ? '\n\n' : ''}${paths.join('\n')}`);
  placeCaretAtContenteditableEnd(box);
  saveFloatingInputDraft(id, box);
  box.dispatchEvent(new Event('input', { bubbles: true }));
  box.focus();
  return true;
}

// Only consume drags originating from the file manager; native file-drop routing stays intact.
document.addEventListener('dragover', event => {
  if (event.dataTransfer?.types.includes('application/x-hub-files') && event.target.closest('.floating-input-box, #mr-input-box')) {
    event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = 'copy';
  }
}, true);
document.addEventListener('drop', event => {
  const incoming = event.dataTransfer?.getData('application/x-hub-files');
  const box = event.target.closest('.floating-input-box, #mr-input-box');
  if (!incoming || !box) return;
  event.preventDefault(); event.stopImmediatePropagation();
  try {
    const paths = JSON.parse(incoming);
    if (!Array.isArray(paths) || !paths.length || !paths.every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('无效的文件路径');
    if (box.id === 'mr-input-box') window.MeetingRoom.appendFilePaths(paths);
    else addFilePathsToConversation(paths, box.closest('.floating-input-bar').dataset.sessionId);
  } catch (error) { chatgptBridgeController.showStatus(error.message, 'error'); }
}, true);

fileManagerPanel = createFileManagerPanel({
  document,
  window,
  ipcRenderer,
  getActiveContext: getActiveFileManagerContext,
  copyText: text => clipboardController.copyText(text, { source: 'file-manager-path', silent: true }),
  addToConversation: addFilePathsToConversation,
  listConversationTargets: () => [...document.querySelectorAll('.floating-input-bar')]
    .map(node => sessions.get(node.dataset.sessionId)).filter(session => session && !session.readOnly)
    .map(session => ({ id: session.id, label: session.title || session.id })),
  openPathInHub: (filePath, openOptions = {}) => openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
    ...openOptions,
  }),
  onLayoutChange: refitActiveTerminalFromPreview,
});
fileManagerPanel.init();
window.FileManagerPanel = fileManagerPanel;

// main.js 的最后一道导航保护：若某个未接线/第三方生成的 file:// 链接试图替换 Hub
// 主页面，main 会阻止整页导航并把本地路径送回这里，仍按统一规则打开预览面板。
ipcRenderer.on('preview-local-file', (_event, filePath) => {
  openPathInHub(filePath, {
    cwd: getActivePreviewCwd(),
    requireExistsForRel: false,
  });
});

// 2026-05-23 maintainer：补全 main.js nav-guard 副作用 — 群聊/会议消息中 marked 渲染
//   出的 <a href="http(s)://..."> 若不在 capture 阶段截走，会触发主 webContents
//   will-navigate / setWindowOpenHandler，被 nav-guard 一律 shell.openExternal
//   弹到系统浏览器，绕过 in-app 预览。preview-body 内由 controller 自己处理，
//   rt-file-link 由 meeting-room.js 处理，其余 http(s) / 原始 file:// 链接统一走预览面板。
document.addEventListener('click', (e) => {
  const a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a) return;
  if (a.closest('#preview-body')) return;
  if (a.classList.contains('rt-file-link')) return;
  const href = a.getAttribute('href') || '';
  const isWebUrl = /^https?:\/\//i.test(href);
  const isLocalFileUrl = /^file:/i.test(href);
  if (!isWebUrl && !isLocalFileUrl) return;
  e.preventDefault();
  e.stopPropagation();
  if (isLocalFileUrl) {
    try {
      openPathInHub(fileURLToPath(href), {
        cwd: getActivePreviewCwd(),
        requireExistsForRel: false,
      });
    } catch (error) {
      console.warn('[hub] invalid local file link blocked:', href, error && error.message);
    }
    return;
  }
  // Ctrl/Cmd + 点击：直接用系统默认浏览器打开（Issue #526），普通点击仍走内置预览。
  const webLinkOpen = require('./web-link-open.js');
  if (webLinkOpen.wantsExternalBrowser(e)) {
    void openWebLinkExternally(href, webLinkOpen);
    return;
  }
  openPreviewPanel(href, { preview: true });
}, true);

function openWebLinkExternally(href, webLinkOpen = require('./web-link-open.js')) {
  return webLinkOpen.openInExternalBrowser(href, {
    shell,
    onOpened: () => showToast('已用默认浏览器打开', 'info'),
    onError: (error) => showToast(`默认浏览器打开失败：${String(error && error.message || error)}`, 'error'),
  });
}
window.__hubOpenWebLinkExternally = openWebLinkExternally;

// --- Terminal buffer reading and activity monitor ---
function classifySessionRuntimeFrame(session, lines) {
  if (isNativeSession(session)) return { state: 'unknown', confidence: 'none', reason: 'native-only' };
  if (isCodeAgentKind(session?.kind)) return classifyTerminalRuntime('codeagent', lines);
  if (isClaudeRuntimeSession(session)) return classifyTerminalRuntime('claude', lines);
  if (session && isCodexKind(session.kind)) return classifyTerminalRuntime('codex', lines);
  return { state: 'unknown', confidence: 'none', reason: 'unsupported-runtime', evidence: '' };
}

function clearSessionConnectionIssue(sessionOrId, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session || !session.connectionIssue) return false;
  const issueMessage = String(session.connectionIssue.message || '');
  // 记下被清掉的那条签名。TUI（尤其 Codex）会把整屏反复重绘，同一段报错文本会
  // 一次次重新流过 PTY；不记签名的话，用户点进来清掉的下一帧就又被判成断连，
  // 「运行异常」永远下不去 —— 这正是 2026-08-28 用户反馈的现象。
  if (options.acknowledged !== false) markStreamDisconnectAcknowledged(session);
  session.connectionIssue = null;
  session._streamDisconnectTail = '';
  if (issueMessage && session.lastError === issueMessage) session.lastError = null;
  if (options.render !== false) {
    scheduleSessionListRender();
    schedulePersist();
  }
  return true;
}

// 用户点进会话 = 看过这条提醒了。与「等你响应」「已完成未读」同一套语义：
// 提醒只提醒一次，处理过就撤掉，除非它再次发生。
// 除了清 connectionIssue，还必须把 RUNTIME_FAILED 降下来 —— 它是终态，
// session-runtime-truth 的 terminal-state-resurrection 守卫会挡住后续的弱证据，
// 光清 connectionIssue 的话会话照样挂在「⚠ 运行异常」分区里。
function acknowledgeSessionFailureState(sessionOrId, options = {}) {
  const session = typeof sessionOrId === 'string' ? sessions.get(sessionOrId) : sessionOrId;
  if (!session) return false;
  let changed = clearSessionConnectionIssue(session, { render: false });
  if (session.unfinishedTurn && !session.unfinishedTurn.acknowledged) {
    session.unfinishedTurn.acknowledged = true;
    rememberUnfinishedTurnAck(session.id, session.unfinishedTurn);
    changed = true;
  }
  if (getSessionRuntimeTruth(session).state === RUNTIME_FAILED) {
    const applied = observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'user-acknowledged-failure',
      // 用户亲眼看过，是这条时间线上最强的证据；低一档会被存量 FAILED 压住。
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Date.now(),
      reason: 'user-opened-session-after-failure',
    });
    if (applied && applied.applied) changed = true;
  }
  if (changed && options.render !== false) {
    scheduleSessionListRender();
    schedulePersist();
  }
  return changed;
}

function raiseStreamDisconnectFailure(sessionId, issue, options = {}) {
  const session = sessions.get(sessionId);
  if (!isAiRuntimeSession(session) || session.status === 'dormant' || !issue) return false;
  const observedAt = Number(options.observedAt) || Date.now();
  issue = { ...issue, observedAt };
  if (!shouldRaiseStreamDisconnect(session, issue)) return false;

  session._connectionIssueAck = null;
  session.connectionIssue = {
    type: issue.type,
    message: issue.message,
    signature: issue.signature,
    observedAt,
    occurrenceId: issue.occurrenceId || null,
    turnId: issue.turnId || null,
  };
  session.lastError = issue.message;
  clearSessionAttention(session);
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && observedAt >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = observedAt - runStartedAt;
  }
  session.runStartedAt = null;
  if (isCodexKind(session.kind)) clearCodexCardWorking(sessionId);
  else {
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, observedAt);
  }
  observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: options.authoritative ? 'codex-task-complete-error' : 'pty-stream-disconnected',
    confidence: options.authoritative ? CONFIDENCE_AUTHORITATIVE : CONFIDENCE_STRONG,
    observedAt,
    startedAt: runStartedAt,
    completedAt: observedAt,
    turnId: issue.turnId || null,
    reason: 'network-stream-disconnected',
    evidence: issue.message,
  });
  _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return true;
}

function noteStreamDisconnect(sessionId, data) {
  if (isNativeSession(sessions.get(sessionId))) return false;
  const session = sessions.get(sessionId);
  if (!isAiRuntimeSession(session) || session.status === 'dormant') return false;
  const tracked = appendStreamDisconnectChunk(session._streamDisconnectTail, data);
  session._streamDisconnectTail = tracked.tail;
  if (!tracked.issue) return false;
  return raiseStreamDisconnectFailure(sessionId, tracked.issue);
}

// PTY 跑的 Claude / Codex：这一轮是否已被 hook / transcript / rollout 权威地结束。
// 所有「凭终端画面写运行中」的入口都先问它：结束了的一轮，只能由 UserPromptSubmit、
// task_started 这类新的边界重新开启，屏幕上的旧帧（包括 Stop hook 运行时的状态行）不行。
function ptyTurnClosedAuthoritatively(session, truth = getSessionRuntimeTruth(session)) {
  return !!session && session.agentRuntime === 'pty' && !!truth
    && [RUNTIME_COMPLETED, RUNTIME_IDLE, 'interrupted', RUNTIME_FAILED].includes(truth.state)
    && truth.confidence === CONFIDENCE_AUTHORITATIVE;
}

// hook 子进程是各自独立完成的，到达顺序不保证：一轮已经关闭后，还可能收到它的
// PreToolUse / SubagentStart、提问工具的 PostToolUse、PermissionRequest。这些迟到事件
// 只能留作历史，不能把关闭的一轮重新打开（审查 R5：Codex Esc 中断 0.4s 后被迟到的
// tool-start 改回运行，60s 不收尾）。中断在 renderer 里记为权威 IDLE
// （codex-turn-aborted / claude 中断标记），会话刚建好时的空闲不是权威的，不算关闭。
// 新一轮一定先经过 UserPromptSubmit / 本地提交 / task_started，此后状态不再是关闭态。
function hookTurnClosed(session, truth = session ? getSessionRuntimeTruth(session) : null) {
  if (!session || !truth || sessionRuntimeIsActive(session)) return false;
  if ([RUNTIME_COMPLETED, RUNTIME_FAILED, 'interrupted'].includes(truth.state)) return true;
  return truth.state === RUNTIME_IDLE && truth.confidence === CONFIDENCE_AUTHORITATIVE;
}

// Stop 先于 transcript 终态到达、画面又确实在跑 Stop hook 时，运行状态暂时保留，
// 但必须有能结束它的真实证据（2026-09-25 审查：旧帧让会话 182 秒停在运行中）：
//   · transcript 终态到达 → 权威完成覆盖（不经过这里）；
//   · 画面不再有运行标记，连续两次确认 → 收尾；
//   · 运行标记还在，但那一行文字 30 秒没变 → 那是停住的旧帧（Claude 真在跑 hook 时
//     状态行的秒数每秒都在刷新），收尾。
// 不依赖用户切回这个会话，也不依赖终端再有新输出。
const CLAUDE_STOP_HOOK_RESOLVE_MS = 1000;
// 新一轮的边界：本地提交或 UserPromptSubmit。Stop hook 收尾检查只认挂起时的那一轮。
function notePtyTurnBoundary(session) {
  if (!session) return;
  session._ptyTurnSeq = (session._ptyTurnSeq || 0) + 1;
  session._claudeStopHookHold = null;
}
const CLAUDE_STOP_HOOK_STALE_FRAME_MS = 30 * 1000;
function scheduleClaudeStopHookResolution(sessionId, stopAt) {
  const session = sessions.get(sessionId);
  if (!session) return;
  if (session._claudeStopHookTimer) clearTimeout(session._claudeStopHookTimer);
  const hold = { stopAt, quietChecks: 0, turnSeq: session._ptyTurnSeq || 0 };
  session._claudeStopHookHold = hold;
  const tick = () => {
    const latest = sessions.get(sessionId);
    if (!latest || latest._claudeStopHookHold !== hold) return;
    latest._claudeStopHookTimer = null;
    const truth = getSessionRuntimeTruth(latest);
    // 已经不在运行、已由语义事件接管，或者 Stop 之后已经开始了新一轮：都不归这里管。
    if (latest.status === 'dormant' || ![RUNTIME_RUNNING, RUNTIME_STARTING].includes(truth.state)
        || !String(truth.source || '').startsWith('pty-')
        || (latest._ptyTurnSeq || 0) !== hold.turnSeq) {
      latest._claudeStopHookHold = null;
      return;
    }
    let frame = null;
    try { frame = classifySessionRuntimeFrame(latest, terminalActivityMonitor.extractLiveScreenLines(sessionId)); } catch {}
    const now = Date.now();
    let finished = null;
    if (frame && frame.state === 'running') {
      hold.quietChecks = 0;
      // 真在跑 hook 时，状态行里的秒数每秒都在变。同一行文字 30 秒纹丝不动，就是停住的
      // 旧帧。不看 _lastOutputTs：周期巡检每次重读同一帧都会把它刷新，旧帧就能无限续命。
      const evidence = String(frame.evidence || '');
      if (evidence !== hold.evidence) { hold.evidence = evidence; hold.evidenceSince = now; }
      if (now - (hold.evidenceSince || now) >= CLAUDE_STOP_HOOK_STALE_FRAME_MS) finished = 'claude-stop-hooks-stale-frame';
    } else {
      hold.quietChecks += 1;
      if (hold.quietChecks >= 2) finished = 'claude-stop-hooks-finished';
    }
    if (!finished) {
      latest._claudeStopHookTimer = setTimeout(tick, CLAUDE_STOP_HOOK_RESOLVE_MS);
      return;
    }
    latest._claudeStopHookHold = null;
    latest._agentWorking = null;
    latest._runSource = null;
    latest.runStartedAt = null;
    disarmPtyBurstFallback(latest, now);
    // Stop 本身就是这一轮的权威结束，这里只是补上当时被 Stop hook 推迟的那一步。
    observeSessionRuntime(latest, {
      state: RUNTIME_COMPLETED,
      source: finished,
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: now,
      completedAt: now,
      startedAt: latest.lastRunStartedAt || 0,
      evidence: frame && frame.evidence || null,
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
    updateFloatingBarState();
    scheduleSessionListRender();
    schedulePersist();
  };
  session._claudeStopHookTimer = setTimeout(tick, CLAUDE_STOP_HOOK_RESOLVE_MS);
}

// What a PTY runtime observation can change that the sidebar (or anything it
// re-renders) displays. A running TUI repaints its status line several times a
// second; each repaint renews the truth's observedAt/expiresAt heartbeat but
// usually changes nothing visible. On the live Hub (2026-10-08) 41 of 50
// full sidebar rebuilds in 15 s were such heartbeats. The effective truth at
// `at` is included so a renewal of an expired observation still repaints.
function ptyObservationSidebarSignature(session, at) {
  const truth = session.runtimeTruth || {};
  const effective = getSessionRuntimeTruth(session, { now: at });
  return JSON.stringify([session.status, effective.state, effective.source, effective.confidence, effective.evidence,
    truth.state, truth.source, truth.confidence, truth.evidence, truth.reason, truth.turnId, truth.startedAt, truth.completedAt,
    (truth.corroborations || []).map(item => [item.source, item.state]),
    session.runStartedAt, session.lastRunStartedAt, session.lastRunDurationMs, session.lastCompletedAt, session.lastMessageTime,
    session.unreadCount, session.needsUserInput, session.replyReady, session.isWaiting, session.attentionState,
    session.replyTier, session.replyTierAt, session.replyEverPinned,
    session.waitingReason, session.waitingText, session.replyReadyText,
    session._agentWorking, session._runSource, session._ptyRuntimeState, session._ptyRuntimeReason, session._ptyRuntimeEvidence]);
}

function applyPtyRuntimeObservation(session, runtime, observedAt = Date.now()) {
  if (isNativeSession(session)) return false;
  if (!session || !runtime || session.status === 'dormant') return false;
  if (!isClaudeRuntimeSession(session) && !isCodexKind(session.kind) && !isCodeAgentKind(session.kind)) return false;

  const at = Number(observedAt) || Date.now();
  const sidebarBefore = ptyObservationSidebarSignature(session, at);
  const truthBefore = getSessionRuntimeTruth(session, { now: at });
  // Codex keeps the composer visible while a task runs, and its fullscreen
  // history view can hide Working entirely. Input-ready pixels do not close a
  // native turn: task_complete / turn_aborted / failure own that transition.
  if (session.agentRuntime === 'pty' && isCodexKind(session.kind)
      && (runtime.state === 'idle' || (runtime.state === 'running'
        && truthBefore.state === RUNTIME_RUNNING && truthBefore.confidence === CONFIDENCE_AUTHORITATIVE))) {
    clearPtyInputReadyCandidate(session);
    return false;
  }
  const wasRunning = [RUNTIME_STARTING, RUNTIME_RUNNING].includes(truthBefore.state)
    || session.status === 'running';
  const fallbackArmed = canUsePtyBurstFallback(session, at);
  let changed = false;

  if (runtime.state === 'running' && ptyTurnClosedAuthoritatively(session, truthBefore)) {
    // PTY 跑的 Claude / Codex 有 hook 与 transcript 作为权威生命周期：一轮由它们判定结束后，
    // 屏幕上残留的旧状态行（Codex 内联界面的旧帧留在缓冲区里）不能把会话拽回「运行中」。
    // 新一轮必须由 UserPromptSubmit / task_started 这类新的边界开启（2026-09-25 真机：
    // 每次完成约一秒后都被 codex-interrupt-footer 改回运行）。
    clearPtyRunningAnimationCandidate(session);
    return false;
  }
  if (runtime.state === 'running') {
    // Do not let an idle TUI animation start a task from nothing. A local Enter
    // arms the PTY fallback, while hook/rollout lifecycle events set running
    // independently. The screen classifier upgrades either weak path once it
    // sees an actual provider running marker.
    // "esc to interrupt" / provider active rows are strong current-screen
    // evidence, not generic byte activity. They must be able to repair a
    // prematurely completed status even after the submit fallback was disarmed.
    const strongCurrentScreen = runtime.confidence === CONFIDENCE_STRONG;
    if (!wasRunning && !fallbackArmed && !strongCurrentScreen) {
      clearPtyRunningAnimationCandidate(session);
      return false;
    }
    // A failed turn can leave its last animated frame on screen. Do not erase
    // an authoritative error merely because that stale frame repainted; a new
    // prompt/task_started boundary will make `wasRunning` or `fallbackArmed`
    // true and legitimately allow the next turn through.
    if (truthBefore.state === RUNTIME_FAILED && !wasRunning && !fallbackArmed) {
      clearPtyRunningAnimationCandidate(session);
      return false;
    }
    if (!wasRunning && !fallbackArmed) {
      const animation = advanceRunningAnimationCandidate(
        session._ptyRunningAnimationCandidate,
        runtime,
        at,
      );
      session._ptyRunningAnimationCandidate = animation.candidate;
      if (!animation.confirmed) return false;
    } else {
      clearPtyRunningAnimationCandidate(session);
    }
    clearPtyInputReadyCandidate(session);
    session._ptyRuntimeSawRunning = true;
    if (session._ptyRuntimePendingTimer) {
      clearTimeout(session._ptyRuntimePendingTimer);
      session._ptyRuntimePendingTimer = null;
    }
    session._ptyRuntimeState = runtime.state;
    session._ptyRuntimeReason = runtime.reason || null;
    session._ptyRuntimeEvidence = runtime.evidence || null;
    session._ptyRuntimeObservedAt = at;
    if (!session.runStartedAt) {
      session.runStartedAt = at;
      changed = true;
    }
    if (!session._runSource || session._runSource === 'burst') {
      session._runSource = 'pty-semantic';
      changed = true;
    }
    if (!session._agentWorking) {
      session._agentWorking = 'pty';
      changed = true;
    }
    if (sessionNeedsUserInput(session)) clearSessionAttention(session);
    session._lastOutputTs = at;
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: `pty-${runtime.reason || 'active-frame'}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: at,
      startedAt: session.runStartedAt || at,
      evidence: runtime.evidence || null,
    });
    if (transition.applied) changed = true;
  } else if (runtime.state === 'idle' || runtime.state === 'waiting') {
    clearPtyRunningAnimationCandidate(session);
    // An input-ready frame is the missing-completion escape hatch. It does not
    // fabricate transcript text or unread counts; a delayed authoritative Stop
    // hook/task_complete can still enrich the card afterwards.
    const codeagentMenu = isCodeAgentKind(session.kind)
      && (CODEAGENT_MENU_REASONS.has(runtime.reason) || CODEAGENT_MENU_REASONS.has(session._ptyRuntimeReason));
    if (!wasRunning && !codeagentMenu) return false;
    if (runtime.state === 'idle' && claudeBackgroundKeepsRunning(session._claudeBackgroundTasks)) {
      return false;
    }
    if (runtime.state === 'idle' && !ptyInputReadyIsStable(session, runtime, at)) return false;
    if (runtime.state === 'waiting') clearPtyInputReadyCandidate(session);
    const runStartedAt = Number(session.runStartedAt) || Number(session._ptyFallbackArmedAt) || 0;
    if (runtime.state === 'idle'
        && !codeagentMenu && !session._ptyRuntimeSawRunning
        && (!runStartedAt || at - runStartedAt < PTY_RUNTIME_SUBMIT_PENDING_MS)) {
      return false;
    }
    if (runStartedAt > 0 && at >= runStartedAt) {
      session.lastRunStartedAt = runStartedAt;
      session.lastRunDurationMs = at - runStartedAt;
    }
    session.runStartedAt = null;
    if (runtime.state === 'waiting') {
      // A live confirmation overlay is stronger than transcript silence: the
      // provider has stopped generating and is explicitly blocked on the user.
      // Keep this lightweight so a delayed authoritative Stop/task_complete can
      // still record the completed turn and unread notification exactly once.
      markSessionNeedsUserInput(session, {
        reason: runtime.reason || 'pty-interactive-confirmation',
        text: runtime.evidence || null,
      });
    } else if (sessionNeedsUserInput(session)) {
      clearSessionAttention(session);
    }
    if (isCodexKind(session.kind) || isCodeAgentKind(session.kind)) {
      clearCodexCardWorking(session.id);
    } else {
      session._agentWorking = null;
      session._runSource = null;
      disarmPtyBurstFallback(session, at);
    }
    const transition = observeSessionRuntime(session, {
      state: runtime.state === 'waiting' ? RUNTIME_WAITING : RUNTIME_COMPLETED,
      source: `pty-${runtime.reason || runtime.state}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: at,
      startedAt: runStartedAt,
      completedAt: runtime.state === 'idle' ? at : 0,
      reason: runtime.reason || null,
      evidence: runtime.evidence || null,
    });
    if (transition.applied) changed = true;
  }

  if (!changed) return false;
  session._ptyRuntimeState = runtime.state;
  session._ptyRuntimeReason = runtime.reason || null;
  session._ptyRuntimeEvidence = runtime.evidence || null;
  session._ptyRuntimeObservedAt = at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(session.id);
  if (ptyObservationSidebarSignature(session, at) !== sidebarBefore) scheduleSessionListRender();
  schedulePersist();
  return true;
}

const terminalActivityMonitor = createTerminalActivityMonitor({
  sessions,
  terminalCache,
  getActiveSessionId: () => activeSessionId,
  // PTY output can update preview/running/idle several times in one burst.
  // Route those state changes through the same coalescer as semantic events so
  // a classification change never rebuilds the sidebar for every chunk.
  renderSessionList: scheduleSessionListRender,
  schedulePersist,
  updateStreamingIndicator: (sessionId) => {
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  },
  hasSemanticCardWorking,
  // Only suppress PTY fallback while an authoritative semantic signal is
  // actually active. The old predicate returned true merely because the
  // session *kind* was Claude/Codex/Kimi. When settings.json lost the Hub
  // UserPromptSubmit hook, Claude could work for minutes while status stayed
  // idle because its PTY bytes were permanently ignored. The fallback below
  // remains available, but only after an explicit local prompt arms it.
  hasSemanticWorking: (s) => {
    if (!s) return false;
    const truth = getSessionRuntimeTruth(s);
    if (truth.state !== RUNTIME_RUNNING) return false;
    return (isClaudeRuntimeSession(s) && s._agentWorking === 'hook')
      || (isTranscriptCliKind(s.kind) && hasSemanticCardWorking(s))
      || (s._runSource === 'pty-semantic' && s._agentWorking === 'pty');
  },
  needsPtyBurstUpgrade: (s) => {
    const state = getSessionRuntimeTruth(s).state;
    return state === RUNTIME_STARTING || state === RUNTIME_UNKNOWN;
  },
  canUsePtyBurstFallback,
  onPtyBurstStarted: (session, observedAt) => {
    const previousTruth = getSessionRuntimeTruth(session, { now: observedAt });
    const semanticUpgrade = isTranscriptCliKind(session.kind)
      && (previousTruth.state === RUNTIME_STARTING || previousTruth.state === RUNTIME_UNKNOWN);
    const provider = String(session.kind || 'terminal').replace(/-resume$/i, '').toLowerCase();
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: semanticUpgrade ? `${provider}-pty-output-after-submit` : 'pty-byte-burst',
      confidence: semanticUpgrade ? CONFIDENCE_SEMANTIC : CONFIDENCE_FALLBACK,
      observedAt,
      startedAt: session.runStartedAt || session._ptyFallbackArmedAt || observedAt,
      expiresAt: semanticUpgrade ? observedAt + _CODEX_CARD_WORK_MAX_MS : 0,
      evidence: `${session.kind || 'terminal'} PTY output burst`,
    });
  },
  onPtyBurstSettled: (session, settledAt) => {
    disarmPtyBurstFallback(session, settledAt);
    const currentTruth = getSessionRuntimeTruth(session, { now: settledAt });
    if (String(currentTruth.source || '').endsWith('-pty-output-after-submit')) {
      // Silence is not completion for transcript-backed agents. Keep the
      // semantic turn alive until task_complete/Stop, a strong input-ready
      // frame, or the long missing-completion expiry.
      session.status = 'running';
      return;
    }
    observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'pty-byte-quiet',
      confidence: CONFIDENCE_FALLBACK,
      observedAt: settledAt,
      reason: 'burst-silence-window',
    });
  },
  onSemanticWorkExpired: (session, observedAt) => {
    observeSessionRuntime(session, {
      state: RUNTIME_UNKNOWN,
      source: 'semantic-work-expired',
      confidence: CONFIDENCE_INFERRED,
      observedAt,
      reason: 'missing-authoritative-completion',
    });
  },
  classifyRuntimeState: classifySessionRuntimeFrame,
  onRuntimeState: applyPtyRuntimeObservation,
  canObserveRuntimeState: (session) => isClaudeRuntimeSession(session) || !!(session && (isCodexKind(session.kind) || isCodeAgentKind(session.kind))),
});
const {
  getQuestionsSignature,
  readTerminalPreview,
  extractTailLines,
  isWaitingForUser,
  onTerminalOutput,
  clearSession: clearTerminalActivitySession,
} = terminalActivityMonitor;
// --- IPC event handlers ---
function writeTerminalChunk(sessionId, cached, data) {
  if (!cached || !data) return;
  const sess = sessions.get(sessionId);
  if (sess && isCodexKind(sess.kind)) {
    const pinAfterWrite = shouldAutoPinCodexTerminal(sessionId, cached);
    // Preserve native text and cursor visibility, including user text which
    // happens to match a historical placeholder. The CLI owns its TUI frames.
    cached.terminal.write(data);
    if (pinAfterWrite) scheduleCodexBottomPin(sessionId, cached);
  } else {
    cached.terminal.write(data);
  }
}

// Meeting-room used to switch an embedded xterm tab when an AI avatar was
// clicked. Embedded terminals were removed in v1.6.1, so expose the current
// architecture's equivalent: leave the meeting and open that child session in
// top-level function accidentally becoming a Window property.
window.openMeetingMemberSession = function openMeetingMemberSession(sessionId) {
  if (!sessionId || !sessions.has(sessionId)) return false;
  void selectSession(sessionId, { forceScrollBottom: true });
  return true;
};

// This explicit shortcut inspects a live terminal without waking a dormant
// writer, dismissing its runtime failure or sending any input.
window.openMeetingMemberCli = async function openMeetingMemberCli(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return { ok: false, reason: '该成员会话暂不可用' };
  if (session.status === 'dormant') return { ok: false, reason: '该成员 CLI 已关闭；请从会话列表自行恢复后查看' };
  await selectSession(sessionId, { forceScrollBottom: true, inspectOnly: true, splitBypass: true });
  if (activeSessionId !== sessionId) return { ok: false, reason: '当前已切换到其他会话' };
  return { ok: true };
};

const XTERM_REPLAY_CHUNK_CHARS = 64 * 1024;

async function writeXtermAndWait(terminal, data) {
  if (!terminal || !data) return;
  const source = String(data);
  for (let start = 0; start < source.length;) {
    let end = Math.min(source.length, start + XTERM_REPLAY_CHUNK_CHARS);
    if (end < source.length) {
      const last = source.charCodeAt(end - 1);
      if (last >= 0xD800 && last <= 0xDBFF) end += 1;
    }
    await new Promise((resolve) => {
      try { terminal.write(source.slice(start, end), resolve); } catch { resolve(); }
    });
    start = end;
    // Snapshot hydration is recovery work, not a reason to block input/paint.
    // Yield between chunks while preserving the exact byte/order stream.
    if (start < source.length) await new Promise(resolve => setTimeout(resolve, 0));
  }
}

async function replayTerminalSnapshot(cached, snapshot) {
  if (!cached || !cached.terminal || !snapshot) return;
  const operations = Array.isArray(snapshot.operations) ? snapshot.operations : null;
  const snapshotText = typeof snapshot === 'object'
    ? String(snapshot.text || '')
    : (typeof snapshot === 'string' ? snapshot : '');

  if (!operations) {
    await writeXtermAndWait(cached.terminal, snapshotText);
    return;
  }

  // Structured snapshots preserve resize boundaries without making the main
  // process build a headless framebuffer for every opened/resumed session.
  // Start the serialized base at the geometry it was captured with, then apply
  // ordered writes/resizes. The normal fit pass below restores current UI size.
  const baseCols = Math.max(2, Number(snapshot.baseCols) || cached.terminal.cols);
  const baseRows = Math.max(1, Number(snapshot.baseRows) || cached.terminal.rows);
  try {
    if (cached.terminal.cols !== baseCols || cached.terminal.rows !== baseRows) {
      cached.terminal.resize(baseCols, baseRows);
    }
  } catch {}
  await writeXtermAndWait(cached.terminal, snapshotText);
  for (const operation of operations) {
    if (!operation || typeof operation !== 'object') continue;
    if (operation.type === 'resize') {
      const cols = Math.max(2, Number(operation.cols) || cached.terminal.cols);
      const rows = Math.max(1, Number(operation.rows) || cached.terminal.rows);
      try {
        if (cached.terminal.cols !== cols || cached.terminal.rows !== rows) {
          cached.terminal.resize(cols, rows);
        }
      } catch {}
    } else if (operation.type === 'write') {
      await writeXtermAndWait(cached.terminal, String(operation.data || ''));
    }
  }
}

async function hydrateTerminalFromSnapshot(sessionId, cached) {
  if (!cached || cached._hydrated || cached._hydrating) return;
  cached._hydrating = true;
  let snapshot = null;
  try {
    snapshot = await ipcRenderer.invoke('get-session-buffer-snapshot', sessionId);
  } catch (err) {
    console.warn('[terminal] snapshot hydrate failed:', err && err.message);
  }
  if (terminalCache.get(sessionId) !== cached) return;
  const snapshotSeq = snapshot && Number.isFinite(Number(snapshot.seq)) ? Number(snapshot.seq) : 0;
  cached._replayingSnapshot = true;
  try { await replayTerminalSnapshot(cached, snapshot); } finally { cached._replayingSnapshot = false; }
  if (terminalCache.get(sessionId) !== cached) return;
  cached._hydratedSeq = snapshotSeq;

  // Keep live IPC output queued until the snapshot parser has really finished,
  // then drain until stable. Previously `_hydrated` flipped immediately after
  // terminal.write(), while xterm was still parsing a megabyte-scale snapshot;
  // fit/refresh ran against an empty buffer and some Canvas surfaces stayed
  // visually blank even though later data existed.
  while (cached._pendingOutput.length) {
    const pending = cached._pendingOutput.splice(0);
    cached._pendingOutputBytes = 0;
    for (const item of pending) {
      const itemSeq = Number(item.seq);
      if (Number.isFinite(itemSeq) && itemSeq <= cached._hydratedSeq) continue;
      const data = String(item.data || '');
      await writeXtermAndWait(cached.terminal, data);
      if (Number.isFinite(itemSeq)) cached._hydratedSeq = Math.max(cached._hydratedSeq, itemSeq);
      onTerminalOutput(sessionId, String(item.data || '').length);
      noteCardTerminalOutput(sessionId);
    }
  }
  cached._hydrated = true;
  cached._hydrating = false;
  // Snapshot replay reconstructs history, but the live CLI remains the
  // authority for its current full-screen frame. Force one final-size redraw
  // after the replay barrier. This also self-heals any partial ANSI frame that
  // was captured while a long Codex session was actively painting.
  cached._needsPtyRedraw = true;
  // showTerminal 里 hydrate 是 void 调用，紧跟其后的 rAF 会在快照还没回来时就
  // fitAndResizeTerminal —— 也就是说那次 fit 作用在一个空终端上，而真正的内容是之后
  // 才写进来的，此后再没有任何一次 fit/pin。内容量一变（尤其带绝对定位的 TUI 帧），
  // 布局就可能停在按空终端算出来的状态。回灌完成后补一次 fit + 置底。
  if (sessionId === activeSessionId
      && (!primaryTerminalDormant() || cached.container.closest('.terminal-panel') !== terminalPanelEl)) {
    fitAndResizeTerminal(sessionId, cached, { force: true, forcePtyResize: true });
    cached._needsPtyRedraw = false;
    refreshTerminalRendererSurface(cached);
    const native = isNativeAgent(sessions.get(sessionId)) || isCodexKind(sessions.get(sessionId)?.kind);
    if (!native || shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
    requestAnimationFrame(() => {
      if (terminalCache.get(sessionId) !== cached) return;
      if (!cached.opened || !cached.container || !cached.container.offsetWidth) return;
      fitAndResizeTerminal(sessionId, cached, { force: true });
      refreshTerminalRendererSurface(cached);
      if (!native || shouldAutoPinCodexTerminal(sessionId, cached)) pinTerminalViewportToBottom(cached);
    });
  }
}

// Tool block folding 已废弃（2026-04-28）：之前 Claude session 的 ● tool 块下方
// 非 tool 行被改写成 "⋯ N lines" + xterm decoration 弹窗，长会话 buffer 滚动 +
// Codex/Gemini 路径不一致会渲染叠字错位。所有 kind 的 terminal-data 现在统一直写。

const CARD_STREAM_SETTLE_RETRY_MS = [1000, 2500, 6000];
const nativeLocalHealth = require('./hub-feedback-health').start({
  ping: () => ipcRenderer.invoke('hub:feedback-ping'),
  enabled: () => !document.hidden && [...sessions.values()].some(session => session.status !== 'dormant'
    && ['codex-app-server','claude-stream-json'].includes(session.runtimeBackend)
    && ['starting','running'].includes(session.nativeRuntime?.state)),
});
window.addEventListener('unload', () => nativeLocalHealth.dispose(), {once:true});

// pi、opencode 这类供应商 CLI 在终端里跑（不是原生运行时），但主进程照样从它们的事件流推「内容更新」（core/pi-cli-session.js → codex-content-updated）。
// 以前这里不认它们，进行中的工作状态、工具进度和半截回答全被丢掉，切走再切回才看到（Issue #189，2026-12-05）。
function cardSessionSupportsLiveRefresh(session) {
  if (!session) return false;
  return session.channelPrimary === 'structured' || isNativeSession(session) || isClaudeFamily(session.kind) || isCodexKind(session.kind) || isKimiCliKind(session.kind)
    || require('../core/acp-profiles').PROVIDER_CLI_KINDS.includes(String(session.kind || '').replace(/-resume$/, ''));
}

function clearCardSettleRefresh(sessionId) {
  if (!window._cardStopFallbackBySid) return;
  const state = window._cardStopFallbackBySid.get(sessionId);
  if (state && state.timer) {
    try { clearTimeout(state.timer); } catch {}
  } else if (state) {
    // Compatibility with the previous single-timeout map shape.
    try { clearTimeout(state); } catch {}
  }
  window._cardStopFallbackBySid.delete(sessionId);
}

function clearCardLiveRefreshState(sessionId) {
  clearCardSettleRefresh(sessionId);
  if (!window._cardReloadState || !window._cardReloadState.has(sessionId)) return;
  const state = window._cardReloadState.get(sessionId);
  if (state && state.pendingTimer) {
    try { clearTimeout(state.pendingTimer); } catch {}
  }
  window._cardReloadState.delete(sessionId);
}

function refreshStructuredLiveCard(local, before) {
  if (before === null || local?.channelPrimary !== 'structured') return;
  if (require('./turn-live-status').runtimeLiveSignature(local.nativeRuntime) === before) return;
  markStructuredStreamEvent(local.id);
  requestCardIncrementalRefresh(local.id, { reason: 'native-runtime', force: true });
}
function requestCardIncrementalRefresh(sessionId, options = {}) {
  if (document.hidden || sessionId !== activeSessionId || currentView !== 'card'
      || typeof loadSessionHistoryToOverlay !== 'function') return false;
  const session = sessions.get(sessionId);
  if (!cardSessionSupportsLiveRefresh(session)) return false;

  if (!window._cardReloadState) window._cardReloadState = new Map();
  let state = window._cardReloadState.get(sessionId);
  if (!state) {
    state = {
      lastReloadAt: 0,
      pendingTimer: null,
      inProgress: false,
      queued: false,
      lastReason: null,
    };
    window._cardReloadState.set(sessionId, state);
  }
  // A queued DSH turn can start and finish while another refresh is in flight.
  // Keep the first observed turn until the overlay has actually caught up.
  if (session.runtimeBackend === 'acp' && /^deepseek-acp(?:-resume)?$/.test(session.kind)) {
    state.dshSinceTurnId ||= session.nativeRuntime?.turnId;
  }
  state.lastReason = options.reason || 'terminal-output';
  if (options.catchUp) state.catchUp = true;

  if (state.inProgress) {
    if (options.dshFirstText) state.dshFirstText = true;
    state.queued = true;
    return true;
  }
  if (state.pendingTimer) {
    if (!options.force) return true;
    try { clearTimeout(state.pendingTimer); } catch {}
    state.pendingTimer = null;
  }

  const delay = require('./native-card-refresh').refreshDelay(session, state, Date.now(), options.force);
  state.pendingTimer = setTimeout(() => {
    state.pendingTimer = null;
    if (document.hidden || sessionId !== activeSessionId || currentView !== 'card') return;
    if (!cardSessionSupportsLiveRefresh(sessions.get(sessionId))) return;
    if (state.inProgress) {
      state.queued = true;
      return;
    }
    state.inProgress = true;
    state.lastReloadAt = Date.now();
    const refreshStarted = performance.now();
    // 终端会话取最后 4 张而不是 1 张：两次刷新之间可能落了不止一张（手机发的话没有电脑占位卡，
    // 只取最后一张就永远漏掉它）。catchUp（窗口重新可见、手机刚发话）按整页补齐。
    const refreshOptions = {
      incremental: true,
      parseOpts: isNativeSession(sessions.get(sessionId))
        ? { limit: Infinity, latestTurn: true, turnId: sessions.get(sessionId)?.nativeRuntime?.turnId }
        : state.catchUp ? undefined : { limit: 4, fromTail: true },
    };
    state.catchUp = false;
    if (sessions.get(sessionId)?.runtimeBackend === 'claude-stream-json') refreshOptions.parseOpts = { nativeLive: true };
    const turnId = refreshOptions.parseOpts?.turnId;
    if (state.dshSinceTurnId && state.dshSinceTurnId !== turnId && refreshOptions.parseOpts?.latestTurn)
      refreshOptions.parseOpts.dshSinceTurnId = state.dshSinceTurnId;
    loadSessionHistoryToOverlay(sessionId, refreshOptions)
      .then(result => {
        if (state.dshSinceTurnId && turnId && !result?.error) state.dshSinceTurnId = turnId;
      })
      .catch(error => console.warn('[card live-refresh:' + state.lastReason + '] failed:', error))
      .finally(() => {
        state.lastDurationMs = performance.now() - refreshStarted;
        state.inProgress = false;
        if (!state.queued) return;
        state.queued = false;
        const first = state.dshFirstText;
        state.dshFirstText = false;
        requestCardIncrementalRefresh(sessionId, {
          reason: 'queued-after-inflight',
          force: first,
        });
      });
  }, delay);
  return true;
}

function scheduleCardSettleRefresh(sessionId) {
  clearCardSettleRefresh(sessionId);
  if (sessionId !== activeSessionId || currentView !== 'card'
      || !cardSessionSupportsLiveRefresh(sessions.get(sessionId))) return false;
  if (!window._cardStopFallbackBySid) window._cardStopFallbackBySid = new Map();

  const state = { index: 0, timer: null };
  const scheduleNext = () => {
    const index = state.index;
    const previousDelay = index > 0 ? CARD_STREAM_SETTLE_RETRY_MS[index - 1] : 0;
    const delay = CARD_STREAM_SETTLE_RETRY_MS[index] - previousDelay;
    state.timer = setTimeout(() => {
      if (window._cardStopFallbackBySid.get(sessionId) !== state) return;
      if (!requestCardIncrementalRefresh(sessionId, {
        force: true,
        reason: 'stream-settle-' + CARD_STREAM_SETTLE_RETRY_MS[index] + 'ms',
      })) {
        window._cardStopFallbackBySid.delete(sessionId);
        return;
      }
      state.index += 1;
      if (state.index >= CARD_STREAM_SETTLE_RETRY_MS.length) {
        window._cardStopFallbackBySid.delete(sessionId);
        return;
      }
      scheduleNext();
    }, delay);
  };
  window._cardStopFallbackBySid.set(sessionId, state);
  scheduleNext();
  return true;
}

// 手机 App 刚把一句话送进会话：记下原文（卡片标「手机」），正在看这个会话时立刻按整页补齐卡片。
ipcRenderer.on('session:phone-prompt', (_e, payload) => {
  if (!payload || !payload.sessionId) return;
  require('../core/phone-prompt-origin').remember(payload.sessionId, [payload]);
  requestCardIncrementalRefresh(payload.sessionId, { force: true, catchUp: true, reason: 'phone-prompt' });
});

function noteCardTerminalOutput(sessionId) {
  if(isNativeAgent(sessions.get(sessionId)))return false;
  if (!requestCardIncrementalRefresh(sessionId, { reason: 'terminal-output' })) return false;
  if (isNativeSession(sessions.get(sessionId))) return true;
  scheduleCardSettleRefresh(sessionId);
  return true;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && activeSessionId) requestCardIncrementalRefresh(activeSessionId, { force: true, catchUp: true, reason: 'visible-again' });
});

ipcRenderer.on('codex-content-updated', (_e, event) => {
  const {sessionId} = event;
  markStructuredStreamEvent(sessionId);
  recordNativeContent(sessions.get(sessionId), event);
  requestCardIncrementalRefresh(sessionId,{reason:'app-server-item',force:event.dshFirstText,dshFirstText:event.dshFirstText});
});

ipcRenderer.on('codex-backstage-updated', (_event, event) => {
  terminalCache.get(event.sessionId)?._codexBackstage?.notify(event);
});
// 每个会话最后一次终端输出的时间：跳转后台的状态点据此判断「可能卡住 N 秒」。
const lastPtyOutputAt = new Map();
ipcRenderer.on('terminal-data', (_e, { sessionId, data, seq }) => {
  lastPtyOutputAt.set(sessionId, Date.now());
  // 结构化会话打开真实终端期间，终端里还在走的结构化记录输出不算「真实终端已画出」，交接完成时再收起动画。
  if (!channelWarmupGate().has(sessionId)) terminalWarmup.output(sessionId, data);
  require('./pty-attention-controls').notePtyOutput(sessionId);
  noteStreamDisconnect(sessionId, data);
  const cached = terminalCache.get(sessionId);
  if (!cached) return;
  if (!cached._hydrated) {
    const item = { data: String(data || ''), seq };
    cached._pendingOutput.push(item);
    cached._pendingOutputBytes += item.data.length;
    while (cached._pendingOutputBytes > MAX_PENDING_TERMINAL_BYTES && cached._pendingOutput.length > 1) {
      const dropped = cached._pendingOutput.shift();
      cached._pendingOutputBytes -= dropped.data.length;
    }
    return;
  }
  const numericSeq = Number(seq);
  if (Number.isFinite(numericSeq) && numericSeq <= cached._hydratedSeq) return;
  if (Number.isFinite(numericSeq)) cached._hydratedSeq = numericSeq;
  writeTerminalChunk(sessionId, cached, data);
  onTerminalOutput(sessionId, data.length);
  // PTY output is only a wake-up signal. The refresh parses the bounded
  // transcript tail off the renderer thread, so card mode stays live without
  // duplicating ANSI/TUI text. One leading refresh plus three finite settle
  // retries cover late transcript writeback without permanent polling.
  noteCardTerminalOutput(sessionId);
});

// Status updates from our custom statusline script.
// Carries contextPct / cwd / api time / session_name per session + account-wide usage5h/usage7d.
const providerModes = {
  claude: 'subscription',
  gemini: 'subscription',
  codex: 'subscription',
  kimi: 'subscription',
  deepseek: 'api',
};
const accountUsageController = createAccountUsageController({
  document,
  ipcRenderer,
  sessions,
  escapeHtml,
  isMemoOpen: () => memoPanel.isOpen(),
  onAccountsChanged: () => { if (initialSidebarBootDone) renderSessionList(); },
  onRender: () => {
    if (claudeQuotaPanel) claudeQuotaPanel.render();
    // 侧栏 logo 角上的账号序号只取决于账号列表（顺序与名字）；列表变了才重绘侧栏。
    // 以前靠每条 status-event 顺带整表重绘捎上，现在 status-event 只为看得见的变化重绘。
    try {
      // 直接取新快照：同一轮里侧栏可能已缓存了旧快照（审查建议 3）；这里每次刷新只调一次，不贵。
      const accounts = accountUsageController.getSnapshot().accounts || {};
      const key = JSON.stringify(['claude', 'codex', 'antigravity'].map(p => (accounts[p] || []).map(r => [r.profileId, r.profileLabel, !!r.selected])));
      if (key !== lastSidebarAccountKey) { lastSidebarAccountKey = key; scheduleSessionListRender(); }
    } catch { /* 账号快照拿不到时等下次重绘 */ }
  },
});
const renderAccountUsage = accountUsageController.render;
{
  const panelRoot = document.getElementById('account-quota-panel');
  let codeagentQuotaPlacement = null;
  // CodeAgent 也可创建看板；订阅额度段仍遵守发行版 quotaBar 开关。
  const quotaPanelModule = require('./account-quota-panel.js');
  const quotaPanelPolicy = quotaPanelModule.panelAvailability(require('../core/distribution'));
  if (panelRoot && quotaPanelPolicy.enabled) {
    if (quotaPanelPolicy.codeagent && !quotaPanelPolicy.providers.length) {
      codeagentQuotaPlacement = require('./codeagent-quota-placement.js').createQuotaPlacement({ storage: window.localStorage });
      claudeQuotaPanel = require('./codeagent-quota-panel.js').createCodeAgentQuotaPanel({
        document, root: panelRoot, ipcRenderer, storage: window.localStorage,
        getPlacement: () => codeagentQuotaPlacement.get(),
        setPlacement: value => codeagentQuotaPlacement.set(value),
        footerRoot: document.getElementById('rail-codeagent-quota'),
        // CodeAgent 会话和走公司模型反代的 Claude / Codex / DSH 会话，都按实际用的号和模型显示（2026-11-12）。
        getCurrentModel: () => {
          const session = activeSessionId ? sessions.get(activeSessionId) : null;
          return require('./codeagent-quota-bar.js').quotaTargetFor(session)?.model || '';
        },
        getCurrentAccountId: () => {
          const session = activeSessionId ? sessions.get(activeSessionId) : null;
          return require('./codeagent-quota-bar.js').quotaTargetFor(session)?.account || '';
        },
        openAccounts: id => window.__codeagentAccountsOpen?.(id),
      });
      window.codeagentQuotaPanel = claudeQuotaPanel;
      codeagentQuotaPlacement.subscribe(() => claudeQuotaPanel.render());
      // 设置弹窗的标记排在脚本之后，要等页面解析完才绑得上
      const bindQuotaPlacement = () => codeagentQuotaPlacement.bindSelect(document.getElementById('cfg-codeagent-quota-placement-field'), document.getElementById('cfg-codeagent-quota-placement'));
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindQuotaPlacement, { once: true }); else bindQuotaPlacement();
    } else claudeQuotaPanel = quotaPanelModule.createAccountQuotaPanel({
      providers: quotaPanelPolicy.providers,
      document, root: panelRoot, footerRoot: document.getElementById('rail-usage'), escapeHtml, storage: window.localStorage,
      getSnapshot: () => accountUsageController.getSnapshot(),
      // 当前会话是这家 AI 时高亮它的号；否则高亮这家新会话默认的号（快照里 selected）。
      getCurrentProfileId: provider => {
        const s = activeSessionId ? sessions.get(activeSessionId) : null;
        const kind = String(s?.kind || '').replace(/-resume$/, '');
        if (provider === 'claude' && kind === 'claude') return s.claudeProfile || 'default';
        if (provider === 'codex' && kind === 'codex') return s.codexProfile || '';
        if (provider === 'antigravity' && kind === 'gemini') return s.antigravityProfile || '';
        return '';
      },
      refresh: (provider, profileId) => accountUsageController.refreshUsageNow(provider, profileId),
      lookupLocations: ips => ipcRenderer.invoke('ip-location:get', ips),
    });
    claudeQuotaPanel.render();
    // 右侧额度看板左边界可拖（2026-12-01）：宽度记在本机，双击恢复默认；收起成细栏、窄屏浮层时不能拖。
    const QUOTA_WIDTH_KEY = 'hub.accountQuotaPanel.width';
    const setQuotaWidth = (w) => {
      if (w == null) panelRoot.style.removeProperty('--cq-panel-width');
      else panelRoot.style.setProperty('--cq-panel-width', `${w}px`);
    };
    const QUOTA_MIN_WIDTH = codeagentQuotaPlacement ? 256 : 200;
    const savedQuotaWidth = Number(window.localStorage.getItem(QUOTA_WIDTH_KEY));
    if (savedQuotaWidth >= QUOTA_MIN_WIDTH && savedQuotaWidth <= 520) setQuotaWidth(Math.round(savedQuotaWidth));
    require('./edge-resize').attachEdgeResizer({
      document, window, panel: panelRoot, edge: 'left', label: codeagentQuotaPlacement ? '号池额度栏' : '账号看板',
      min: QUOTA_MIN_WIDTH, max: () => Math.max(QUOTA_MIN_WIDTH, Math.min(520, window.innerWidth - 760)),
      enabled: () => !panelRoot.classList.contains('is-collapsed') && !panelRoot.classList.contains('is-overlay'),
      getWidth: () => panelRoot.getBoundingClientRect().width,
      preview: setQuotaWidth,
      commit: (w) => { window.localStorage.setItem(QUOTA_WIDTH_KEY, String(w)); refitOpenTerminals(); },
      reset: () => { window.localStorage.removeItem(QUOTA_WIDTH_KEY); setQuotaWidth(null); refitOpenTerminals(); },
    });
  }
}
// CodeAgent 额度条：每轮回答结束读屏幕 Stats 面板的 Credit（applyCodeAgentScreenContext），每个账号一行。
const codeagentQuotaBar = require('./codeagent-quota-bar.js').createCodeAgentQuotaBar({ document, ipcRenderer, storage: window.localStorage, escapeHtml, getActiveSession: () => sessions.get(getFocusedSessionId()) });
// 有号池额度栏时底栏由它来画，这里只留读数（模型下拉、用量详情还在用）。
if (window.codeagentQuotaPanel) codeagentQuotaBar.setAllowed(false);
codeagentQuotaBar.render();
window.codeagentQuotaBar = codeagentQuotaBar;
// /model 菜单里读到的用量（Credit 三档 + 每个模型的 Token 用量，core/codeagent-usage-menu.js）：启动取一次，主进程记了新快照再取。
function refreshCodeAgentUsage() {
  if (typeof ipcRenderer.invoke !== 'function') return;
  ipcRenderer.invoke('codeagent:usage').then(r => { if (r && r.accounts) {
    codeagentQuotaBar.setUsage(r.accounts, r.defaultModels);
    turnCardRenderer.refreshModelLoads();
    sessionSplit?.secondary()?.renderer.refreshModelLoads();
    try { updateFloatingBarState(); } catch {}
  } }).catch(() => {});
}
refreshCodeAgentUsage();
ipcRenderer.on('codeagent-usage-changed', () => refreshCodeAgentUsage());
ipcRenderer.on('codeagent-input-cleared', (_event, { sessionId, text }) => {
  if (text) require('./floating-input-history').createFloatingInputHistory({ storage: window.localStorage }).push(sessionId, text);
  for (const bar of document.querySelectorAll('.floating-input-bar')) if (bar.dataset.sessionId === sessionId) bar._codeagentInputHistoryChanged?.();
  showToast(text ? '已清掉终端里未发送的内容，按 ↑ 可找回' : '已清掉终端里未发送的内容', 'info');
});
// 欢迎页只提供创建入口；项目数据按需由现有创建面板加载。
homeWorkbench = createHomeWorkbench({
  document,
  ipcRenderer,
  onCreate: intent => launchCenter.open(intent),
  getSessions: () => sessions,
  getMeetings: () => meetings,
  selectSession: id => selectSession(id, { forceScrollBottom: true }),
  selectMeeting: id => { void selectMeeting(id); },
  // 「全部会话 ›」：展开左侧会话列表（折叠着时）并回到顶上。
    showAllSessions: () => {
      if (window.__paperLayout?.locate()) return;
    if (appContainerEl.classList.contains('sidebar-collapsed')) toggleSidebar();
    document.getElementById('session-list')?.scrollTo?.({ top: 0 });
  },
});
homeWorkbench.render();
// 主页「还没连上 AI」提示行与新用户的连接状态行（大卡已挪到账号页「连接与安装」）。
// 主页背景（成对随主题、主题菜单「主页背景」面板）。
try { require('./home-background.js').mount({ document, window }); } catch (error) { console.warn('[home-bg] mount failed:', error && error.message); }
try { require('./home-connect-hint.js').mount({ document, ipcRenderer, window }); } catch (error) { console.warn('[home-connect] mount failed:', error && error.message); }
// 首页样式（2026-12-09 新人一道题）：精简干活 / 精简办公 / 完整界面，见 renderer/hub-layout.js。
try { require('./hub-layout.js').mount({ document, ipcRenderer, window }); } catch (error) { console.warn('[hub-layout] mount failed:', error && error.message); }
// 左侧栏模块按需显隐开关（#3355/#3580，默认全开，老用户零变化）。
try { require('./sidebar-module-visibility.js').mount({ document, window }); } catch (error) { console.warn('[module-visibility] mount failed:', error && error.message); }
// 非侵入式 3 步新手起步卡（#3527/#3504/#3505，严格零历史会话新用户才展示，老用户零打扰）。
try {
  require('./home-starter-card.js').mount({
    document,
    window,
    ipcRenderer,
    getSessionCounts: () => ({
      sessionsCount: Array.from(sessions.values()).filter(s => s && !s.hiddenFromSidebar && !s.meetingId && s.purpose !== 'xresearch-research').length,
      meetingsCount: Object.keys(meetings || {}).length,
    }),
  });
} catch (error) { console.warn('[starter-card] mount failed:', error && error.message); }
// 经典启动中心「选型与安全说明」小链接（#3289/#3606）。
document.getElementById('launch-tool-guide-link')?.addEventListener('click', event => {
  event.preventDefault();
  try {
    require('./tool-selection-security-guide.js').openGuide({
      document,
      window,
      focus: 'tools',
      onPickKind: kind => { document.querySelector(`#launch-center-session-panel .new-session-option[data-kind="${kind}"]`)?.click(); },
    });
  } catch (error) { console.warn('[tool-guide] open failed:', error && error.message); }
});
// 记忆页由左侧第六个功能按钮打开，当前上下文跟随当前聚焦的 session。
const memoryPanel = createMemoryPanel({
  document,
  ipcRenderer,
  escapeHtml,
  openSession: (id) => selectSession(id, { forceScrollBottom: true }),
  getActiveSessionInfo: () => {
    if (window.MeetingRoom?.getActiveMeetingId()) return null;
    const s = sessions.get(getFocusedSessionId());
    return s ? {
      id: s.id,
      cwd: s.cwd,
      kind: s.kind,
      runtimeKind: s.transcriptKind || s.kind,
      title: s.title, titleRevision: Number(s.titleRevision) || 0,
      codexSessionsRoot: s.codexSessionsRoot || null,
      codexProfile: s.codexProfile || null,
      ...claudeSessionAccountMeta(s),
      meetingId: s.meetingId || null,
    } : null;
  },
});
const capabilityPanel = createCapabilityPanel({document,ipcRenderer,escapeHtml,
  getActiveSessionId:()=>getFocusedSessionId()});
function pctClass(pct) { return accountUsageController.pctClass(pct); }
const { surfaceSignature, persistSignature, telemetrySignature, sameSurface, createSessionUpdateGate } = require('./surface-change-gate.js');
function sessionSurfaceSignature(session) {
  return surfaceSignature(session, { details: !!sessionListRenderer.isDetailsEnabled?.() });
}
const sessionUpdateGate = createSessionUpdateGate({
  isDetailsEnabled: () => !!sessionListRenderer.isDetailsEnabled?.(),
  render: () => scheduleSessionListRender(),
  persist: () => schedulePersist(),
  telemetryPersist: () => scheduleTelemetryPersist(),
});
if (typeof window !== 'undefined') window.pctClass = pctClass;

// 会话累计用量只在侧栏「会话详情」打开时显示；主进程自己记账并写单会话文件（main.js 的 sessionUsageService），
// 界面再发起保存会被主进程用自己的值覆盖（persistence-handlers 的 authoritativeUsage），等于白写一份 state.json，所以这里不再保存。
ipcRenderer.on('session-usage-updated', (_e, { sessionId, usage }) => {
  const session = sessions.get(sessionId);
  if (!session) return;
  const details = !!sessionListRenderer.isDetailsEnabled?.();
  const changed = details && !sameSurface(surfaceSignature({ sessionUsage: session.sessionUsage }, { details }),
    surfaceSignature({ sessionUsage: usage }, { details }));
  session.sessionUsage = usage;
  // Claude 状态栏没上报时，用会话记录里最近一次回复的输入量补上上下文占用（Issue #45，core/claude-context-fallback.js）。
  const fallback = require('../core/claude-context-fallback');
  const ctx = fallback.shouldApplyTranscript(session) ? fallback.transcriptContext(session, usage) : null;
  let ctxChanged = false;
  if (ctx && (session.contextPct !== ctx.contextPct || session.contextSource !== 'transcript')) {
    Object.assign(session, { contextPct: ctx.contextPct, contextUsed: ctx.contextUsed, contextSource: 'transcript' });
    ctxChanged = true;
    if (sessionId === activeSessionId) updateActiveMetricsRow();
  }
  if (changed || (ctxChanged && details)) scheduleSessionListRender();
});

ipcRenderer.on('status-event', (_e, payload) => {
  const session = sessions.get(payload.sessionId);
  let surfaceChanged = !session;
  if (session) {
    if (session.contextWindowOverride || session.companyRoute === 'proxy') payload = require('../core/claude-context-fallback').withStatusWindow(session, payload);
    const beforeSurface = sessionSurfaceSignature(session);
    const beforePersist = persistSignature(session);
    const beforeTelemetry = telemetrySignature(session);
    let persistModel = false;
    // 状态栏报了数就以它为准；报空时不抹掉会话记录补上的占用（Issue #45）。
    const keepTranscriptCtx = typeof payload.contextPct !== 'number' && session.contextSource === 'transcript';
    if (typeof payload.contextPct === 'number') session.contextSource = 'statusline';
    if (Object.prototype.hasOwnProperty.call(payload, 'contextPct') && !keepTranscriptCtx) session.contextPct = payload.contextPct;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextUsed') && !keepTranscriptCtx) session.contextUsed = payload.contextUsed;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextMax') && (!session.contextWindowOverride || payload.contextMax > 0)) session.contextMax = payload.contextMax;
    if (Object.prototype.hasOwnProperty.call(payload, 'contextEffectiveMax')) {
      session.contextEffectiveMax = payload.contextEffectiveMax;
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'contextEffectiveObservedAt')) {
      session.contextEffectiveObservedAt = payload.contextEffectiveObservedAt;
    }
    if (typeof payload.contextUsed === 'number') {
      accountUsageController.recordSessionContextSample(session, payload.contextUsed);
    }
    // cwd is write-once: only record it if we don't have one yet. Statusline
    // fires repeatedly and the user's `cd` during the session would otherwise
    // corrupt the saved cwd, breaking future `claude --resume` (CC scopes
    // resume to the transcript's original project slug = original cwd).
    if (payload.cwd && !session.cwd) session.cwd = payload.cwd;
    if (typeof payload.apiMs === 'number') session.apiMs = payload.apiMs;
    if (typeof payload.linesAdded === 'number') session.linesAdded = payload.linesAdded;
    if (typeof payload.linesRemoved === 'number') session.linesRemoved = payload.linesRemoved;
    if (payload.model && payload.model.id) {
      const baseKind = String(session.kind || '').replace(/-resume$/i, '').toLowerCase();
      const allowed = baseKind === 'codex'
        ? isCodexConversationModelId(payload.model.id)
        : baseKind === 'deepseek'
          ? /^deepseek-(?:v4-pro|flash)$/i.test(String(payload.model.id))
          : baseKind === 'deepseek-claude'
            ? require('../core/deepseek-claude-profile').isKnownModel(payload.model.id)
          : true;
      if (allowed && baseKind === 'deepseek-claude') {
        // 状态栏回报的是接入方式下的真实模型名（如 deepseek-flash），Hub 记显示用的 id。
        const profile = require('../core/deepseek-claude-profile');
        const id = profile.normalizeModel(payload.model.id);
        payload = { ...payload, model: { id, displayName: profile.displayName(id, session.deepseekActiveRoute || session.deepseekRoute) } };
      }
      if (allowed) {
        const previousModelId = session.currentModel && session.currentModel.id;
        session.currentModel = payload.model;
        persistModel = previousModelId !== payload.model.id;
        if (payload.sessionId === activeSessionId) updateActiveModelChip();
      }
    }
    // Claude → Hub title sync: only overlay if user hasn't explicitly renamed in Hub.
    // The /rename we inject comes back via this same field — the guard below prevents loops.
    // Meeting room subs keep their default "Claude N" name — auto-rename produces
    // long titles that clutter the narrow tab headers.
    const cleanSessionName = typeof payload.sessionName === 'string' ? payload.sessionName.trim() : '';
    if (shouldAcceptExternalSessionTitle(session, cleanSessionName) && session.title !== cleanSessionName) {
      session.title = cleanSessionName;
      session.claudeSessionName = cleanSessionName;
      if (payload.sessionId === activeSessionId) {
        const el = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-title');
        if (el) el.textContent = cleanSessionName;
      }
    }
    if (payload.sessionId === activeSessionId) updateActiveMetricsRow();
    if (typeof MeetingRoom !== 'undefined' && MeetingRoom.refreshSessionMetrics) {
      MeetingRoom.refreshSessionMetrics(payload.sessionId);
    }
    // 模型、外部标题、首次目录等落盘字段变了立即保存；只有上下文读数变了才走慢保存。
    if (persistModel || !sameSurface(beforePersist, persistSignature(session))) schedulePersist();
    else if (!sameSurface(beforeTelemetry, telemetrySignature(session))) scheduleTelemetryPersist();
    surfaceChanged = !sameSurface(beforeSurface, sessionSurfaceSignature(session));
  }
  // 账号额度读数变了由 accountUsageController 自己重画额度看板（onRender），不用整表重绘侧栏。
  accountUsageController.recordStatusUsage(payload);
  if (surfaceChanged) scheduleSessionListRender();
});

ipcRenderer.on('agent-usage', (_e, totals) => {
  accountUsageController.recordAgentUsage(totals);
  if (homeWorkbench) homeWorkbench.render();
});

// Compact "3m20s" / "1h5m" — used for api duration in the header metrics row.
function formatDuration(ms) {
  if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${s % 60 ? (s % 60) + 's' : ''}`;
  const h = Math.floor(m / 60);
  return `${h}h${m % 60 ? (m % 60) + 'm' : ''}`;
}

// "128k" / "4.2k" / "860" — 覆盖层要在 10px 字号里放得下，所以 token 数走紧凑写法。
function formatTokenCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}

// T2：终端卡右上角的实时量覆盖层 —— ctx% · N tok · ⏱ Ns。
// 工作目录不在这里了（它是面包屑的第一段），模型名也不在（T1 已经进 composer）。
// 这一层只放「随着这一轮跑动而变的数」，卡片视图与 PTY 视图都显示。
function renderMetricsRow(el, session) {
  if (!el || !session) return;
  const parts = [];
  const titleParts = [];
  // 会话刚起来、或者 CLI 状态栏还没被读到时，contextPct 是 null（不是 0）。
  // Number(null) === 0 且 Number.isFinite(0) 为真 —— 只写 Number() 就会把
  // 「还不知道」显示成一个确定的 ctx 0%。那比不显示更糟：用户会据此以为
  // 上下文还空着，然后往里灌一个其实塞不下的大 prompt。不知道就别说。
  const ctxMetrics = require('../core/unified-model-pool').resolveSessionContextMetrics(session);
  const rawPct = typeof ctxMetrics.percent === 'number' ? ctxMetrics.percent : NaN;
  if (Number.isFinite(rawPct)) {
    const pct = Math.max(0, Math.min(100, Math.round(rawPct)));
    parts.push(`ctx ${pct}%`);
    const note = ctxMetrics.overridden
      ? `自定义上下文上限 ${ctxMetrics.overrideWindow.toLocaleString()} tokens`
      : require('../core/claude-context-fallback').contextSourceNote(session);
    titleParts.push(`上下文已用 ${pct}%${note ? `（${note}）` : ''}`);
  }
  const tokens = formatTokenCount(session.contextUsed);
  if (tokens) {
    parts.push(`${tokens} tok`);
    titleParts.push(`约 ${Number(session.contextUsed).toLocaleString()} tokens`);
  }
  if (typeof session.apiMs === 'number' && session.apiMs > 0) {
    parts.push('⏱ ' + formatDuration(session.apiMs));
    titleParts.push('AI 实际工作总时长');
  }
  const text = parts.join(' · ');
  if (el.textContent !== text) el.textContent = text;
  const title = titleParts.join('，');
  if (el.title !== title) el.title = title;
  el.hidden = !text;
}

function updateActiveMetricsRow() {
  const session = activeSessionId ? sessions.get(activeSessionId) : null;
  if (!session) return;
  const row = terminalPanelEl.querySelector('.terminal-metrics');
  if (row) renderMetricsRow(row, session);
}

// 面包屑的工作区段：标签 + 归档提示 + 点击开工作目录小菜单（复制路径 / 资源管理器 / 文件管理）。
// 归档提示原来挂在 header 的 📁 路径 chip 上，那条 chip T2 删了；不搬过来的话，
// 独立会话的归档建议又会退回成「进了没人读的 Map」。
const CRUMB_ARCHIVE_HINT_TITLE = '这个任务还在临时区 · 点击归档到正式项目目录';

function openSessionFilePanel(session) {
  if (!session || !fileManagerPanel) return;
  void fileManagerPanel.toggle(sessionFilesContext(session));
}

function crumbWorkspaceLabel(session) {
  const explicit = String(session && session.workspaceLabel || '').trim();
  if (explicit) return explicit;
  const cwd = String(session && session.cwd || '').trim();
  if (!cwd) return '未设目录';
  const tail = cwd.split(/[\\/]/).filter(Boolean).pop();
  return tail || cwd;
}

function paintCrumbWorkspace(btn, session) {
  if (!btn || !session) return;
  // 写完整路径；放不下时由 toolbar-overflow.js 省中段。没有工作目录的照旧写名字。
  const label = session.cwd || crumbWorkspaceLabel(session);
  if (btn.dataset.fullPath !== label) { btn.dataset.fullPath = label; btn.textContent = label; }
  btn.dataset.root = session.cwd || '';
  btn.disabled = !session.cwd;
  const idleTitle = require('./crumb-workspace-menu').workspaceTooltip(session.cwd);
  const controller = window.WorkspaceController;
  const hasHint = !!(controller
    && typeof controller.hasArchiveSuggestion === 'function'
    && controller.hasArchiveSuggestion('session', session.id));
  btn.classList.toggle('has-archive-hint', hasHint);
  btn.title = hasHint ? CRUMB_ARCHIVE_HINT_TITLE : idleTitle;
  // attachArchiveHint 每次调用都会再挂一个 click 监听，所以只在按钮新建时绑一次，
  // 之后的重画只更新提示态。按钮随 showTerminal 重建，一个按钮只服务一个会话。
  if (btn._crumbBound) return;
  btn._crumbBound = true;
  // 点开是「完整路径 / 复制路径 / 在资源管理器中打开 / 文件管理」小菜单（Issue #1008）；有归档提示时点击仍先走归档。
  const sessionId = session.id;
  const crumbMenus = require('./crumb-workspace-menu');
  const menu = crumbMenus.adoptCrumbWorkspaceMenu(sessionId, btn) || crumbMenus.createCrumbWorkspaceMenu({
    document, window, anchor: btn, key: sessionId,
    getCwd: () => (sessions.get(sessionId) || session).cwd,
    isRemote: () => !!(sessions.get(sessionId) || session).codeagentRemote,
    copy: text => clipboard.writeText(text),
    reveal: target => ipcRenderer.invoke('open-path', target),
    openFiles: () => openSessionFilePanel(sessions.get(sessionId) || session),
    notify: (text, level) => showToast(text, level),
  });
  const attached = !!(controller
    && typeof controller.attachArchiveHint === 'function'
    && controller.attachArchiveHint(btn, 'session', session.id, {
      hintTitle: CRUMB_ARCHIVE_HINT_TITLE,
      idleTitle,
      onFallback: () => menu.toggle(),
    }));
  if (!attached) btn.addEventListener('click', () => menu.toggle());
}

function updateActiveCrumbWorkspace() {
  const session = activeSessionId ? sessions.get(activeSessionId) : null;
  if (!session || !terminalPanelEl) return;
  const btn = toolbarCrumbEl && toolbarCrumbEl.querySelector('.crumb-workspace');
  if (btn) paintCrumbWorkspace(btn, session);
}

// 归档建议到达时立刻重画面包屑的工作区段，否则要等下一个 status-event
// 才看得见提示态。和 AI 群聊那侧的监听对称（meeting-room.js 只处理 meeting scope）。
// 只重画，不弹任何东西——是否归档由用户点它决定。
window.addEventListener('workspace-archive-suggestion', (event) => {
  const detail = event && event.detail;
  if (!detail || detail.scope !== 'session') return;
  if (!activeSessionId || detail.id !== activeSessionId) return;
  updateActiveCrumbWorkspace();
});

function _latestAssistantCardForSession(sessionId) {
  const cards = Array.from(document.querySelectorAll(
    `#msg-overlay > .turn-card[data-session-id="${CSS.escape(String(sessionId || ''))}"]:not(.user)`,
  )).filter(card => {
    const turn = window._sessionTurns && window._sessionTurns.get(card.dataset.turnId);
    return turn && !isTurnComplete(turn);
  });
  return cards.length ? cards[cards.length - 1] : null;
}

// 工具活动 hook 触发的整卡重画按卡合并（2026-12-06 压测，见 renderer/render-throttle.js）：一轮几百次工具调用时
// 每个 hook 都同步整卡重画，界面进程被占满、点什么都没反应，最后被判定挂死而重载。空闲时第一下照旧立即画。
// 用 var + 函数声明：选会话、卡片呈现等更早定义的函数也会调用它，不能有 const 的暂时性死区。
var liveHookRerenderCoalescer; // 不写初值：这一行执行时不把更早建好的合并器清掉
function liveHookRerenders() {
  if (!liveHookRerenderCoalescer) liveHookRerenderCoalescer = require('./render-throttle').createRerenderCoalescer(turnId => rerenderTurn(turnId));
  return liveHookRerenderCoalescer;
}

function _upsertLiveHookActivity(session, payload) {
  if (!session || !payload) return null;
  const event = String(payload.event || '');
  const isTool = event === 'tool-start' || event === 'tool-complete' || event === 'tool-failed';
  const isSubagent = event === 'subagent-start' || event === 'subagent-stop';
  const isTask = event === 'task-start' || event === 'task-complete';
  if (!isTool && !isSubagent && !isTask) return null;
  const status = event.endsWith('-failed') ? 'failed'
    : event.endsWith('-complete') || event.endsWith('-stop') ? 'completed'
      : 'running';
  const id = String(
    payload.toolCallId
    || payload.agentId
    || payload.taskId
    || `${event}:${payload.toolName || payload.agentType || payload.taskSubject || Date.now()}`,
  );
  const name = isSubagent
    ? `Subagent${payload.agentType ? ` · ${payload.agentType}` : ''}`
    : isTask
      ? 'Task'
      : (payload.toolName || 'Tool');
  const input = isSubagent || isTask
    ? { description: payload.taskSubject || payload.agentType || name }
    : (payload.toolInput ?? {});
  const activity = {
    id,
    callId: payload.toolCallId || null,
    name,
    input,
    status,
    ...(status === 'running' ? { startedAt: Number(payload.eventAt) || Date.now() } : {
      completedAt: Number(payload.eventAt) || Date.now(),
      result: String(payload.toolResult || payload.errorDetails || payload.error || ''),
      isError: status === 'failed',
    }),
    turnId: payload.turnId || null,
    source: `claude-hook-${event}`,
  };
  if (!Array.isArray(session.liveToolActivities)) session.liveToolActivities = [];
  let index = session.liveToolActivities.findIndex(item => item && item.id === id);
  if (index < 0 && status !== 'running') {
    for (let i = session.liveToolActivities.length - 1; i >= 0; i--) {
      const candidate = session.liveToolActivities[i];
      if (candidate && candidate.status === 'running' && candidate.name === name) { index = i; break; }
    }
  }
  if (index >= 0) {
    const previous = session.liveToolActivities[index];
    if (status === 'running' && ['completed', 'failed', 'cancelled'].includes(previous.status)) {
      // Async observer hooks may finish out of order. Once the matching call is
      // terminal, a delayed start record can enrich nothing and must not regress it.
      return normalizeToolActivity(previous);
    }
    const hasFreshInput = typeof activity.input === 'string'
      ? activity.input.trim().length > 0
      : activity.input && typeof activity.input === 'object' && Object.keys(activity.input).length > 0;
    const inferredDuration = status !== 'running' && previous.startedAt && activity.completedAt
      ? Math.max(0, activity.completedAt - previous.startedAt)
      : null;
    session.liveToolActivities[index] = {
      ...previous,
      ...activity,
      id: previous.id || activity.id,
      input: hasFreshInput ? activity.input : previous.input,
      durationMs: activity.durationMs ?? previous.durationMs ?? inferredDuration,
    };
  } else {
    session.liveToolActivities.push(activity);
    session.liveToolActivities = session.liveToolActivities.slice(-24);
  }

  const card = _latestAssistantCardForSession(session.id);
  if (card && card.dataset.turnId) {
    session.livePresentationCardId = card.dataset.turnId;
    liveHookRerenders().schedule(card.dataset.turnId, { group: session.id });
  }
  const stored = session.liveToolActivities[index >= 0 ? index : session.liveToolActivities.length - 1];
  const normalized = normalizeToolActivity(stored);
  if (status === 'running') {
    session.currentCardActivity = {
      turnId: payload.turnId || null,
      activityId: normalized.id,
      status: normalized.status,
      label: [normalized.title, normalized.detail].filter(Boolean).join('：'),
      observedAt: Number(payload.eventAt) || Date.now(),
    };
  } else {
    const stillRunning = [...session.liveToolActivities].reverse().find(item => item && item.status === 'running');
    const next = stillRunning ? normalizeToolActivity(stillRunning) : normalized;
    session.currentCardActivity = {
      turnId: payload.turnId || null,
      activityId: next.id,
      status: next.status,
      label: stillRunning
        ? [next.title, next.detail].filter(Boolean).join('：')
        : `刚完成：${[next.title, next.detail].filter(Boolean).join('：')}`,
      observedAt: Number(payload.eventAt) || Date.now(),
    };
  }
  return normalized;
}

// Claude Code hooks drive the session state.
// - 'prompt' (UserPromptSubmit): fires the moment user presses Enter.
//   Immediately flag the session as running — faster & more precise than
//   the 200-byte PTY heuristic.
// - 'stop' (Stop): fires when the agent loop finishes. Triggers unread/time bump.
ipcRenderer.on('hook-event', (_e, payload = {}) => {
  const {
    event,
    eventAt,
    sessionId,
    claudeSessionId,
    cwd,
    latestUserMessage,
    backgroundTasks,
    injectedContinuation,
    sessionCrons,
    error,
    errorDetails,
    lastAssistantMessage,
    notificationType,
    message,
    title,
    toolName,
    toolCallId,
    turnId,
    toolInput,
    toolResult,
    agentId,
    agentType,
    taskId,
    taskSubject,
  } = payload;
  const s = sessions.get(sessionId);
  let hookIdentityConflict = false;
  if (s) {
    const boundClaudeSessionId = String(s.ccSessionId || '');
    const incomingClaudeSessionId = String(claudeSessionId || '');
    let initialCwdMismatch = false;
    if (!boundClaudeSessionId && cwd && s.cwd) {
      try { initialCwdMismatch = path.resolve(cwd).toLowerCase() !== path.resolve(s.cwd).toLowerCase(); }
      catch {}
    }
    hookIdentityConflict = (boundClaudeSessionId && incomingClaudeSessionId
      && boundClaudeSessionId !== incomingClaudeSessionId) || initialCwdMismatch;
  }
  if (hookIdentityConflict) return;
  if (s) {
    // Persist CC session id + cwd the first time we learn them so resumes work.
    if (!agentId && claudeSessionId && s.ccSessionId !== claudeSessionId) {
      s.ccSessionId = claudeSessionId;
      const collapsed = collapseDormantNativeDuplicates(sessions);
      if (collapsed.length) scheduleSessionListRender();
      schedulePersist();
    }
    // Only capture cwd ONCE (first hook). Updating on every hook lets a later
    // user `cd` mutate the saved value, which then breaks `claude --resume` on
    // next launch — CC stores transcripts under a project slug derived from
    // the cwd at CREATE time, so resume must spawn in that same cwd.
    if (!agentId && cwd && !s.cwd) {
      s.cwd = cwd;
      schedulePersist();
    }
    // Authoritative preview: CC's own transcript JSONL. Wins over any regex
    // extraction from the xterm buffer — no more "assistant content misread
    // as user question" false positives.
    if (!agentId && latestUserMessage) {
      const preview = buildPreviewFromUserMessage(latestUserMessage);
      if (preview && preview !== s.lastOutputPreview) {
        s.lastOutputPreview = preview;
        s._previewFromTranscript = true;
        // Sync lastMessageTime with the preview change. Previously time only
        // updated on Stop (via onReplyCompleteFromHook), so if Stop missed or
        // only UserPromptSubmit fired, the sidebar showed fresh text next to a
        // stale timestamp. Keep text and time in lockstep — a preview change
        // IS a message event regardless of event type.
        s.lastMessageTime = Date.now();
        scheduleSessionListRender();
        schedulePersist();
      }
    }
  }
  // 回合结束 / 出错：先把排队的工具活动重画做掉，最后一条工具不会停在「进行中」。
  if (event === 'stop' || event === 'stop-failure') liveHookRerenders().flushGroup(sessionId);
  if (event === 'stop') {
    const outcome = onReplyCompleteFromHook(sessionId, eventAt, {
      backgroundTasks,
      sessionCrons,
      lastAssistantMessage,
    });
    if (outcome?.completed) flushRenameToClaude(sessionId);
    // A new turn landed — ask minimap to rescan for any new prompt ticks.
    const cached = terminalCache.get(sessionId);
    if (cached && cached._minimap) cached._minimap.invalidate();
  }
  else if (['tool-start', 'tool-complete', 'tool-failed', 'subagent-start', 'subagent-stop', 'task-start', 'task-complete'].includes(event)) {
    const truthBeforeActivity = s ? getSessionRuntimeTruth(s) : null;
    const turnClosed = hookTurnClosed(s, truthBeforeActivity);
    const isLateStartAfterTerminal = event.endsWith('-start') && turnClosed;
    // Hook subprocesses can finish out of order. A late PreToolUse/SubagentStart
    // from the closed turn must not resurrect an already completed/failed card;
    // the next real turn is armed by UserPromptSubmit before its tools run.
    const activity = isLateStartAfterTerminal ? null : _upsertLiveHookActivity(s, {
      event, eventAt, toolName, toolCallId, turnId, toolInput, toolResult,
      error, errorDetails, agentId, agentType, taskId, taskSubject,
    });
    const questionText = event === 'tool-start' && !isLateStartAfterTerminal ? ptyToolQuestionText(toolName, toolInput) : '';
    if (questionText) {
      // 提问类工具一开始就是在等人：PTY 会话没有结构化请求，只能靠 PreToolUse 知道。
      onClaudeNeedsInput(sessionId, eventAt, { reason: 'pty-ask-user', text: questionText });
    } else if (s && event === 'tool-complete' && isPtyQuestionTool(toolName) && !turnClosed) {
      // 用户已在终端里答完，CLI 继续往下跑。
      clearSessionWaitingState(sessionId);
      observeSessionRuntime(s, { state: RUNTIME_RUNNING, source: 'pty-question-answered',
        confidence: CONFIDENCE_AUTHORITATIVE, observedAt: eventAt, turnId, evidence: null });
    } else if (activity && event.endsWith('-start') && activity.status === 'running') {
      observeSessionRuntime(s, {
        state: RUNTIME_RUNNING,
        source: `${payload.provider === 'codex' ? 'codex' : 'claude'}-${event}`,
        confidence: CONFIDENCE_AUTHORITATIVE,
        observedAt: eventAt,
        turnId,
        evidence: [activity.title, activity.detail].filter(Boolean).join('：'),
      });
    }
    updateFloatingBarState();
    scheduleSessionListRender();
  }
  else if (event === 'prompt') onPromptSubmittedFromHook(sessionId, eventAt, { provider: payload.provider, turnId, injected: injectedContinuation === true, programMessage: isProgramMessagePrompt(latestUserMessage) });
  else if (event === 'stop-failure') onClaudeStopFailure(sessionId, eventAt, {
    error,
    errorDetails,
    lastAssistantMessage,
  });
  else if (event === 'permission-request' && !hookTurnClosed(s)) onClaudeNeedsInput(sessionId, eventAt, {
    reason: 'claude-permission-request',
    text: ptyPermissionEvidence(s, toolName, toolInput)
      || (payload.provider === 'codex' ? 'Codex 等待权限确认' : 'Claude Code 等待权限确认'),
  });
  else if (event === 'notification') onClaudeNotification(sessionId, eventAt, {
    notificationType,
    message,
    title,
  });
});

// Claude AskUserQuestion / ExitPlanMode、Codex request_user_input：工具一开始就在等人。
const PTY_QUESTION_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode', 'request_user_input']);
function isPtyQuestionTool(toolName) {
  return PTY_QUESTION_TOOLS.has(String(toolName || ''));
}
function ptyToolQuestionText(toolName, toolInput) {
  if (!isPtyQuestionTool(toolName)) return '';
  let input = toolInput;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = null; } }
  if (toolName === 'ExitPlanMode') {
    const plan = String(input && input.plan || '').trim();
    return '确认计划后继续' + (plan ? '：\n' + (plan.length > 600 ? plan.slice(0, 598) + '…' : plan) : '');
  }
  const questions = Array.isArray(input && input.questions) ? input.questions : [];
  const lines = questions.map(question => {
    const options = (Array.isArray(question && question.options) ? question.options : [])
      .map(option => option && (option.label || option)).filter(value => typeof value === 'string' && value);
    return [question && (question.question || question.header) || '', options.length ? '选项：' + options.join(' / ') : '']
      .filter(Boolean).join('\n');
  }).filter(Boolean);
  return lines.join('\n\n') || '请在终端回答问题';
}

// renderer 里有 14 处调用 showToast，却一直没有定义（调用即 ReferenceError，
// 之前只在少见的原生分支里，没人撞上）。复用群聊分叉已有的轻提示。
// 错误类（5.5.24）：2.6 秒来不及读，改成停留 8 秒、悬停不消失，带「详情」可展开成错误卡（含求助按钮）。
// 提示闸门（core/notice-gate.js）：自动恢复、探测、后台任务、同会话同原因的重复提示都在这里拦下，只进日志。
const noticeGate = require('../core/notice-gate').createNoticeGate({
  log: (event, detail) => { try { ipcRenderer.send('notice-gate:muted', detail); } catch {} },
});
window.__hubNoticeGate = noticeGate;
// 闸门自己出错时宁可多显示一条，也不能把真失败吞掉（fail-open）。
function noticeGateAllows(notice) {
  try { return noticeGate.decide(notice).show !== false; }
  catch (error) { try { console.warn('[notice-gate] decide failed, showing notice:', error && error.message); } catch {} return true; }
}

function showToast(message, level, options = {}) {
  // 渲染进程里直接调 showToast 的大多是用户刚点的按钮的结果，默认算 user-action；后台来源要显式带 noticeKind。
  if ((level === 'error' || level === 'warning') && !noticeGateAllows({ message, level, sessionId: options.sessionId, noticeKind: options.noticeKind || 'user-action' })) return null;
  if (message === '已停止') return require('./composer-codeagent-input').showStopToast(document, message);
  // options.sessionId：这条报错属于哪个会话，提示上的「重启会话」「换模型」只作用在它上面（不猜当前会话）。
  if (level === 'error') {
    const extra = { ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.resendText ? { resendText: options.resendText } : {}), ...(options.resendUncertain ? { resendUncertain: true } : {}), ...(options.forceSend ? { forceSend: true } : {}),
      ...(Array.isArray(options.terminalTail) && options.terminalTail.length ? { terminalTail: options.terminalTail } : {}) };
    return require('./hub-error-card').showErrorToast(document, String(message || ''), Object.keys(extra).length ? extra : undefined);
  }
  require('./groupchat-fork-ui.js').showForkToast(document, String(message || ''), 'info');
}

// CodeAgent 回答里出现了新的模型名（例如公司的 deepseek… 内部名）：加进模型菜单和新建会话的选项。
ipcRenderer.on('codeagent-models-changed', (_event, payload = {}) => {
  if (Array.isArray(payload.options) && payload.options.length) {
    require('../core/model-options.js').setRuntimeModelOptions('codeagent', payload.options);
  }
});

// 主进程推来的会话提示（例如 Token Plan 额度用完、DeepSeek 会话改走官方 API）。
// CodeAgent 首次准备进度（main/ipc/session-handlers.js sendLaunchPhase）：记在会话上，每秒刷新一次「已等 N 秒」，做完就收。
const _launchPhaseTimers = new Map();
ipcRenderer.on('codeagent-launch-phase', (_event, payload = {}) => {
  const sessionId = payload && payload.sessionId;
  const session = sessionId ? sessions.get(sessionId) : null;
  if (!session) return;
  const stop = () => { clearInterval(_launchPhaseTimers.get(sessionId)); _launchPhaseTimers.delete(sessionId); };
  if (payload.clear || !payload.label) {
    delete session.codeagentLaunchPhase;
    stop();
  } else {
    const since = (session.codeagentLaunchPhase && session.codeagentLaunchPhase.since) || session.cardWorkingSince || Date.now();
    session.codeagentLaunchPhase = { label: payload.label, hint: payload.hint || '', picking: !!payload.picking, canSendNow: !!payload.canSendNow, since };
    if (!_launchPhaseTimers.has(sessionId)) {
      _launchPhaseTimers.set(sessionId, setInterval(() => {
        if (!sessions.get(sessionId) || !sessions.get(sessionId).codeagentLaunchPhase) { stop(); return; }
        _updateStreamingIndicator(sessionId);
      }, 1000));
    }
  }
  _updateStreamingIndicator(sessionId);
});

require('./sticky-notice').registerModelCreationConfirmation(ipcRenderer, document);

// 会话已建成、附属步骤没成（新建弹窗发来，renderer/session-create-outcome.js 出文案）：一次性一行提示，按钮紧跟文字。
ipcRenderer.on('session-create-followup', (_event, payload = {}) => {
  require('./session-create-toast').showCreateFollowupToast(document, { sessionId: payload.sessionId, message: payload.message,
    actions: payload.actions, onAction: async (action, sessionId) => {
      if (action === 'open-session') {
        if (!sessions.has(sessionId)) throw new Error('会话已关闭');
        await selectSession(sessionId, { splitBypass: true });
      } else if (action === 'pick-model') {
        // 默认模型下线、已自动换成推荐模型（main/session-model-creation.js）：打开这个会话自己输入框下方的模型菜单。
        if (!sessions.has(sessionId)) throw new Error('会话已关闭');
        await selectSession(sessionId, { splitBypass: true });
        const chip = document.querySelector(`.floating-input-bar[data-session-id="${CSS.escape(sessionId)}"] .composer-model`);
        if (!chip || chip.hidden) throw new Error('模型选择还没准备好');
        chip.click();
      } else if (action === 'proxy-restart') {
        const result = await ipcRenderer.invoke('company-proxy:restart');
        if (!result || result.ok === false) throw new Error((result && result.error) || '没重启成功');
      }
    } });
});

// 左侧「最近删除」：删除的群聊 30 天内可恢复（负责人 #1075）。
document.getElementById('btn-meeting-trash')?.addEventListener('click', () => require('./meeting-trash-panel').open({ document, ipcRenderer }));
// 启动时 state.json 读坏：主进程已改用 state.json.bak（或两份都不可用），这里常驻提示，不让用户以为会话和群聊凭空没了（负责人 #1075）。
void ipcRenderer.invoke('state:load-recovery').then(info => {
  const text = require('./state-recovery-notice').message(info);
  if (text) require('./ui-feedback').showHubAlert(text, { document, sticky: true, title: info.tailRestored ? '历史会话已找回' : '会话总表读坏了，已尽量找回' });
}).catch(() => {});
ipcRenderer.on('session-notice', (_event, payload) => handleSessionNotice(_event, payload));
function handleSessionNotice(_event, payload = {}) {
  // dismissKey：后台状态已恢复（如号池内网共享自动恢复），收掉先前同 key 的提示条，再照常处理本条。
  // 同时让提示闸门忘掉这一类（reasonKey 即 noticeKey），故障恢复后 30 分钟内复发也能再提示。
  if (payload && payload.dismissKey) {
    require('./sticky-notice.js').dismissStickyNotice(document, payload.dismissKey);
    if (typeof noticeGate !== 'undefined') { noticeGate.forget(undefined, payload.dismissKey); noticeGate.forget(undefined, payload.dismissKey + ':'); }
  }
  if (!payload || !payload.message) return;
  if (payload.level === 'error' && (payload.reasonKey === 'codeagent-serve-fallback' || payload.fallbackFailed === true)) restartInPlaceFailed(payload.sessionId, payload.message);
  const session = payload.sessionId ? sessions.get(payload.sessionId) : null;
  const infoNotes = require('./session-info-notes');
  // 会话刚启动时主进程的说明（如 Claude PTY 连接说明）比 session-created 先到，界面还没有这个会话：
  // 先挂起，等该会话的 session-created 登记完再归类进 ⓘ，免得因为「找不到会话」每次启动都出右上角浮条。
  // 兜底：30 秒内一直没等到（会话已关闭、创建失败）就照旧走浮条，说明不丢。
  if (!session && payload.sessionId && payload.persistent === true && !payload._waitedForSession
    && !infoNotes.needsUserAction(payload) && !require('../core/notice-gate').keepVisible(payload)) {
    const pending = handleSessionNotice.pending || (handleSessionNotice.pending = new Map());
    const list = pending.get(payload.sessionId) || [];
    list.push(payload);
    pending.set(payload.sessionId, list);
    if (list.length === 1) setTimeout(() => replayPendingSessionNotices(payload.sessionId), 30000);
    return;
  }
  // 兜底到点仍没有会话：先按会话记进 ⓘ 的说明列表（会话之后出现时 ⓘ 里能看到），再照常走浮条；浮条若被闸门判为重复，说明也不丢。
  if (!session && payload._waitedForSession && payload.sessionId) infoNotes.addSessionInfoNote(payload.sessionId, payload);
  // 收进 ⓘ 的纯说明不打扰人，不过「要不要打扰」的闸门（否则按文案被归成 info / auto 就整条丢了，ⓘ 里也看不到）；
  // 发出方显式标了静默类 noticeKind（auto、recovered……）的仍照闸门只进日志。
  const toInfo = payload.persistent === true && infoNotes.routeSessionNotice(payload, session) === 'info'
    && !require('../core/notice-gate').MUTE_KINDS.has(String(payload.noticeKind || ''));
  // 主进程推来的提示都是自动产生的：先过闸门（换模型卡片是真要用户选的，不拦）。
  if (!payload.modelUnavailable && !toInfo && !noticeGateAllows(payload)) return;
  const text = `${session && session.title ? session.title + '：' : ''}${payload.message}`;
  if (payload.modelUnavailable) {
    require('./sticky-notice').showUnavailableModelNotice(document, { ...payload, message: text, contextLabel: payload.contextLabel || (session && session.title) || '' },
      modelId => ipcRenderer.invoke('codeagent:switch-model', { sessionId: payload.sessionId, modelId }));
    return;
  }
  // persistent：2026-12-04 起要用户动手的（带 action 按钮、requiresAction、noticeKind blocking、error 级别）
  // 和模型降级、退回个人号（noticeType）做右上角常驻浮条；纯说明（连接设置冲突、反代说明……）收进该会话状态行的 ⓘ，见 session-info-notes.js。
  if (toInfo) {
    infoNotes.addSessionInfoNote(payload.sessionId, payload);
    scheduleFloatingBarState();
    return;
  }
  // 只在该会话里才能处理的提示（如「打开后台」手动选模型、信任目录）按会话显隐；登录失效、阻断、模型被换/退回个人号、错误级照旧常显（侧栏没有对应角标）。
  // 群聊成员没有独立输入框：它的会话提示看所在群聊面板在不在屏上（正打开的就是这个群聊）。
  const noticeOwner = payload.sessionId ? sessions.get(payload.sessionId) : null;
  const noticeAnchor = noticeOwner && noticeOwner.meetingId ? () => (activeMeetingId === noticeOwner.meetingId
    ? document.querySelector(`.gms-member-view[data-group-member="${CSS.escape(String(payload.sessionId))}"]`) || document.getElementById('meeting-room-panel')
    : null) : undefined;
  const mustSee = payload.action === 'codeagent-login' || payload.noticeKind === 'blocking' || !!payload.noticeType || payload.level === 'error';
  if (payload.persistent === true) {
    const notices = require('./sticky-notice.js');
    const notice = notices.showStickyNotice(document, text, payload.level, { sessionId: mustSee ? undefined : payload.sessionId, key: payload.noticeKey ? String(payload.noticeKey) : payload.sessionId ? `${payload.sessionId}:${text}` : undefined,
      keepVisible: mustSee, needsAction: !!payload.action, anchor: noticeAnchor });
    if (notice && payload.action && !notice.dataset.action) {
      notice.dataset.action = payload.action;
      if (payload.action === 'codeagent-login') {
        notices.appendCodeAgentLoginButton(document, notice.children[0], ipcRenderer);
        // 会话中途登录过期（Issue #17）：登录完要重启这个会话，终端才读到新凭据、输入框回来。
        if (payload.sessionId && sessions.has(payload.sessionId)) notices.appendCodeAgentRestartButton(document, notice.children[0], ipcRenderer, payload.sessionId, () => notice.remove?.(),
          id => restartSessionInPlace(id));
      }
      else if (payload.action === 'member-card-switch') {
        // 卡片成员改回终端被挡住：重试（再请后台停下、确认后切换）/ 强制切换（不等确认，按中断收尾这一轮后切换）。
        const run = force => async () => {
          const result = await ipcRenderer.invoke('member-card:switch', { sessionId: payload.sessionId, force });
          if (!result || result.ok === false) throw new Error((result && result.message) || '没切换成功');
          notice.remove?.();
        };
        notices.appendActionButton(document, notice.children[0], '重试', run(false));
        notices.appendActionButton(document, notice.children[0], '强制切换', run(true));
      }
      else if (payload.action === 'memory-suspend-idle') notices.appendActionButton(document, notice.children[0], '休眠闲着的会话', async () => {
        // 卡片成员启动时内存紧张（core/session-manager.js）：复用内存条的一键休眠。
        const result = await ipcRenderer.invoke('memory-pressure:suspend-idle');
        if (!result || result.ok === false) throw new Error((result && result.error) || '没休眠成功');
        notice.remove?.();
        showToast(result.requested ? `已休眠 ${result.requested} 个闲着的会话` : '现在没有可以休眠的闲置会话', 'info');
      });
      else if (payload.action === 'open-backstage') notices.appendActionButton(document, notice.children[0], '打开后台', async () => {
        if (!sessions.has(payload.sessionId)) throw new Error('会话已关闭');
        await selectSession(payload.sessionId, { splitBypass: true });
        await openMainBackstage(payload.sessionId);
      });
    }
  }
  else showToast(text, payload.level, { noticeKind: 'user-action', sessionId: payload.sessionId });
}
function replayPendingSessionNotices(sessionId) {
  const list = handleSessionNotice.pending?.get(sessionId);
  if (!list) return;
  handleSessionNotice.pending.delete(sessionId);
  for (const payload of list) handleSessionNotice(null, { ...payload, _waitedForSession: true });
}
// 主进程的 session-created 处理（下文）同步登记 sessions；这里排到微任务里，等它登记完再放行挂起的说明。
ipcRenderer.on('session-created', (_e, data) => {
  const id = data && data.session && data.session.id;
  if (id && handleSessionNotice.pending?.has(id)) Promise.resolve().then(() => replayPendingSessionNotices(id));
});
// ---- session-notice 处理结束（单测按这行截取上面整段）----

// PermissionRequest 不带工具参数（hook 边界的既有约定）；同一次调用的 PreToolUse
// 刚刚把有界参数带了过来，从那条运行中的活动里取「批的是什么」。
function ptyPermissionEvidence(session, toolName, toolInput) {
  const pending = session && Array.isArray(session.liveToolActivities)
    ? [...session.liveToolActivities].reverse().find(item => item && item.status === 'running' && item.name === toolName) : null;
  const input = toolInput ?? (pending ? pending.input : null);
  return ptyToolQuestionText(toolName, input) || ptyPermissionText(toolName, input);
}

// 授权提示带上具体要做的事：命令、文件或地址，用户不用切到终端就知道在批什么。
function ptyPermissionText(toolName, toolInput) {
  if (!toolName) return '';
  let input = toolInput;
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
  // 调用技能（Skill）时写明是哪个技能，免得只看到「等待授权：Skill」不知道在批什么。
  const skill = /^skill$/i.test(String(toolName)) && input ? String(input.skill || input.name || input.command || '').trim() : '';
  if (skill) return `等待授权：使用技能「${skill.slice(0, 80)}」`;
  const target = input && (input.command || input.cmd || input.file_path || input.path || input.url || input.pattern);
  const detail = Array.isArray(target) ? target.join(' ') : String(target || '').trim();
  return `等待授权：${toolName}` + (detail ? '\n' + (detail.length > 400 ? detail.slice(0, 398) + '…' : detail) : '');
}

function isProgramMessagePrompt(text) {
  return typeof text === 'string' && require('./team-notice-identity').isTeamMessage(text);
}
function onPromptSubmittedFromHook(sessionId, submittedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session) return;
  notePtyTurnBoundary(session);
  // Claude Code 在后台任务结束或 Monitor 产生事件时，会自己注入一条
  // <task-notification> 续跑一轮，并照样发 UserPromptSubmit。这不是用户发言：
  // 未读要留着，后台任务清单也要留到这一轮的 Stop 带来新清单为止。
  const injected = options.injected === true;
  const transition = applyPromptSubmitted(session, { submittedAt, turnId: options.turnId, acknowledgesReply: !injected && options.programMessage !== true });
  if (!transition.applied) return;
  liveHookRerenders().cancelGroup(sessionId); // 新回合开始：上一张卡排队的重画不再反刷
  session.currentCardActivity = null;
  session.liveToolActivities = [];
  session.livePresentationCardId = null;
  clearSessionConnectionIssue(session, { render: false });
  armPtyBurstFallback(sessionId, transition.at);
  // 2026-07-20 maintainer：hook prompt = claude 语义工作开始（与 stop hook 配对收尾）
  session._agentWorking = 'hook';
  session._runSource = 'semantic';
  session._lastOutputTs = transition.at;
  session.lastError = null;
  session._lastStopHookTierMeta = null;
  session._lastFullTranscriptReply = null;
  if (!injected) session._claudeBackgroundTasks = [];
  observeSessionRuntime(session, {
    state: RUNTIME_STARTING,
    source: options.provider === 'codex' ? 'codex-user-prompt-submit' : 'claude-user-prompt-submit',
    confidence: CONFIDENCE_SEMANTIC,
    observedAt: transition.at,
    startedAt: transition.at,
    turnId: options.turnId,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
}

// v0.13 · P0 #1: 跟踪窗口最近一次获得 focus 的时间，用于 onReplyCompleteFromHook
// 的 seenByUser 判断加 500ms 缓冲（alt-tab 切回瞬间 document.hasFocus() 还未更新
// 的窗口期会误判 → 错弹红点）。
let _lastWindowFocusAt = Date.now();
window.addEventListener('focus', () => {
  _lastWindowFocusAt = Date.now();
  recoverVisibleActiveTerminalSurface();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    recoverVisibleActiveTerminalSurface();
    void refreshSystemResourceUsage(); void refreshHubProxyInfo();
  }
});

function buildReplyReadyPreview(text, fallback = 'Codex 回复完成，等你继续') {
  const raw = require('../core/brief-detail-split').stripDetailMarkers(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return fallback;
  return raw.length > 120 ? raw.slice(0, 118) + '…' : raw;
}

function clearSessionWaitingState(sessionId, options = {}) {
  const session = sessions.get(sessionId);
  if (!session || !clearSessionAttention(session, options)) return;
  scheduleSessionListRender();
  schedulePersist();
}

function onReplyCompleteFromTranscriptEvent(payload) {
  const { hubSessionId, text, completedAt, meetingId, kind, turnId } = payload || {};
  if (!hubSessionId) return;

  const session = sessions.get(hubSessionId);
  if (!session) return;
  if (session.status === 'dormant') return;
  const isClaudeTranscriptRuntime = isClaudeRuntimeSession(session);
  if (!isTranscriptCliKind(kind) && !isClaudeTranscriptRuntime) return;
  const backgroundActive = isKimiCliKind(session.kind) && hasKimiBackgroundWork(session);
  if (isKimiCliKind(session.kind) && !backgroundActive) {
    clearKimiBackgroundFinishTimer(hubSessionId);
  }

  const preview = buildReplyReadyPreview(text, `${cardWorkingLabel(session)} 回复完成，等你继续`);
  const sig = `${turnId || ''}:${completedAt || ''}:${preview}`;
  if (session._lastTranscriptReadySig === sig) return;
  if (isClaudeTranscriptRuntime && !isStructuredBackend(session)) {
    // Legacy PTY Claude closes attention/unread through Stop. The authoritative
    // terminal transcript is an independent runtime fallback: it must close a
    // stuck "running" state without replaying applyReplyCompleted and double
    // counting unread when Stop arrives as well. Structured backends have no Stop
    // hook and must use the ordered completion reducer below: native stream-json,
    // and CodeAgent card sessions (serve over ACP, kind still Claude family).
    // 卡片视图的 CodeAgent 以前落进这一支，后台答完不记「有新回复」（无蓝点、主页待阅读不计）。
    const at = normalizeEventTime(completedAt, Date.now());
    const fullText = typeof text === 'string' && text.trim() ? text : '';
    if (fullText) {
      if (hasPin(fullText)) session.replyEverPinned = true;
      session._lastFullTranscriptReply = { text: fullText, at, turnId: turnId || null };
      // Stop hook 先到且被 1200 字截断时，完整 transcript 到齐后在同一未读回合内补充分档（只升不降，不重复加未读，不复活已读）。
      const hookMeta = session._lastStopHookTierMeta;
      if (hookMeta && !hookMeta.seen && !hookMeta.silent && sessionHasCompletedUnread(session)
          && Math.abs(at - hookMeta.at) <= 120_000) {
        noteReplyTier(session, fullText, hookMeta.at, { silent: false, seen: false, truncated: false });
      }
    }
    // 多个后台任务或代理工作仍保持活跃；单个常驻 shell 不阻止前台回复收尾。
    if (claudeBackgroundKeepsRunning(session._claudeBackgroundTasks)) {
      session._lastTranscriptReadySig = sig;
      session.lastMessageTime = Math.max(Number(session.lastMessageTime) || 0, at);
      session.lastOutputPreview = preview;
      recordSessionArtifacts(session, text || preview, at);
      scheduleSessionListRender();
      schedulePersist();
      return;
    }
    const startedAt = Number(session.runStartedAt) || Number(session.lastRunStartedAt) || 0;
    if (startedAt > 0 && at >= startedAt) {
      session.lastRunStartedAt = startedAt;
      session.lastRunDurationMs = at - startedAt;
    }
    session.runStartedAt = null;
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, at);
    clearSessionConnectionIssue(session, { render: false });
    session._lastTranscriptReadySig = sig;
    session.lastMessageTime = at;
    session.lastCompletedAt = Math.max(Number(session.lastCompletedAt) || 0, at);
    session.lastOutputPreview = preview;
    recordSessionArtifacts(session, text || preview, at);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: 'claude-transcript-complete',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Math.max(at, Date.now()),
      completedAt: at,
      startedAt: session.lastRunStartedAt || 0,
      turnId,
      evidence: preview,
    });
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    updateFloatingBarState();
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  const isActive = hubSessionId === activeSessionId;
  const focusOk = document.hasFocus() || (Date.now() - _lastWindowFocusAt < 500);
  const seenByUser = isActive && focusOk;
  // A group member can be prompted directly in its CLI without a dispatcher
  // round. Membership alone is not proof that its reply was read. Meeting
  // badges union member IDs, so the later dispatcher event cannot double it.
  // 与 onPromptSubmittedFromTranscriptEvent 的过滤同一口径：这些来源的提问也进 reducer，轮次编号成对。
  // 卡片 CodeAgent（serve/ACP）的提问不进 reducer，时钟里的「当前轮次」只可能是终端阶段留下的，不拿它判这轮过期。
  const promptTracked = isTranscriptCliKind(kind) || session.runtimeBackend === 'claude-stream-json';
  const transition = applyReplyCompleted(session, {
    completedAt,
    turnId,
    text: preview,
    seenByUser: backgroundActive || seenByUser,
    incrementUnread: !backgroundActive,
    keepRunning: backgroundActive,
    promptUntracked: !promptTracked,
  });
  if (!transition.applied) return;
  noteReplyTier(session, typeof text === 'string' && text.trim() ? text : preview, transition.at, {
    silent: transition.silent,
    seen: backgroundActive || seenByUser,
  });
  clearSessionConnectionIssue(session, { render: false });
  session._lastTranscriptReadySig = sig;
  session.lastMessageTime = transition.at;
  recordSessionArtifacts(session, text || preview, transition.at);
  if (backgroundActive) {
    markCodexCardWorking(hubSessionId, 'kimi_background_agent', {
      observedAt: transition.at,
      startedAt: session.runStartedAt || transition.at,
      turnId,
    });
  } else {
    clearCodexCardWorking(hubSessionId);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: `${isKimiCliKind(session.kind)
        ? 'kimi'
        : String(session.kind || '').replace(/-resume$/i, '').toLowerCase() === 'gemini'
          ? 'gemini'
          : 'codex'}-turn-complete`,
      confidence: CONFIDENCE_AUTHORITATIVE,
      // 完成事件经 400ms 防抖才到；期间终端输出记下的「运行」观察时间更晚，
      // 用完成时刻当观察时刻会让这条权威结论被当成过期丢掉（2026-09-25 真机）。
      observedAt: Math.max(transition.at, Date.now()),
      completedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      turnId,
      evidence: preview,
    });
  }

  // 与 onPromptSubmittedFromTranscriptEvent 的开工标记配对：群聊成员干完活要收尾，
  // 否则状态灯会一直卡在运行中，只能等 45 分钟的 maxAge 兜底。群聊的未读仍由
  // meeting-room 管理；这里只用同一有序 reducer 防旧 completion 覆盖新 prompt。
  if (meetingId) {
    if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
    scheduleSessionListRender();
    schedulePersist();
    return;
  }

  session.lastOutputPreview = preview;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
}

function onPromptSubmittedFromTranscriptEvent(payload) {
  const { hubSessionId, text, submittedAt, meetingId, kind, turnId, signalSource } = payload || {};
  if (!hubSessionId) return;
  const session = sessions.get(hubSessionId);
  if (!session) return;
  if (!isTranscriptCliKind(kind) && session.runtimeBackend !== 'claude-stream-json') return;
  if (session.status === 'dormant') return;

  const transition = applyPromptSubmitted(session, { submittedAt, turnId, acknowledgesReply: !isProgramMessagePrompt(text) });
  if (!transition.applied) return;
  liveHookRerenders().cancelGroup(hubSessionId); // 新回合开始：上一张卡排队的重画不再反刷
  session.currentCardActivity = null;
  session.liveToolActivities = [];
  session.livePresentationCardId = null;
  clearSessionConnectionIssue(session, { render: false });
  armPtyBurstFallback(hubSessionId, transition.at);
  session.lastError = null;
  session._lastStopHookTierMeta = null;
  session._lastFullTranscriptReply = null;

  // 2026-07-28 用户反馈：群聊里直接点进 Codex 的 CLI 布置任务，Codex 明明在跑，
  //   状态灯却一直是绿色（就绪），群聊也进不了侧栏的"运行中"分区。
  //   根因就是这里原本第一行就 `if (meetingId) return`——群聊成员的开工信号被整条丢掉。
  //   codex/kimi 的 running 只能由 transcript 事件驱动（byte-burst 对它们是关掉的，
  //   见 terminal-activity-monitor.js），所以这条一早退，就再没有别的东西会标记它在跑。
  //   claude 走 hook 路径本来就没有这层早退，这也是为什么之前只有 codex/kimi 不亮灯。
  // 卡片/预览/未读仍然归 meeting-room.js 那条流水线管，这里只认领"会话自身在不在干活"。
  // agy's PreInvocation hook fires when the model call really starts: same
  // authority as Codex task_started, so the dot shows running, not starting.
  const workingSource = signalSource === 'task_started' || signalSource === 'antigravity_hook'
    ? 'rollout_task_started'
    : 'rollout_user_message';

  if (meetingId) {
    markCodexCardWorking(hubSessionId, workingSource, {
      observedAt: transition.at,
      startedAt: transition.at,
      turnId,
    });
    scheduleSessionListRender();
    return;
  }

  const preview = buildPreviewFromUserMessage(text);
  const sig = `${turnId || ''}:${submittedAt || ''}:${preview}`;
  if (preview && session._lastTranscriptPromptSig === sig) return;
  session._lastTranscriptPromptSig = sig;

  if (preview) {
    session.lastOutputPreview = preview;
    session._previewFromTranscript = true;
  }
  markCodexCardWorking(hubSessionId, workingSource, {
    observedAt: transition.at,
    startedAt: transition.at,
    turnId,
    evidence: preview || null,
  });
  session.lastMessageTime = transition.at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(hubSessionId);
  scheduleSessionListRender();
  schedulePersist();
}

// Hook 服务健康：断开时走读屏兜底（下面清标记），只记日志。原来侧栏顶挂一条英文红框常驻，用户无事可做，
//   2026-12-04 提示盘点 B07 去掉。
let hookUp = true;
ipcRenderer.on('hook-status', (_e, { up }) => {
  const wasUp = hookUp;
  hookUp = up;
  if (wasUp !== up) console.warn('[hook-status]', up ? 'hook server back online' : 'hook server offline — silence fallback active');
  // Hook going down: re-enable the regex-based preview/unread fallback by
  // clearing the "hook is authoritative" flag on every session. Without this
  // the previous successful hook pinned readTerminalPreview into short-circuit
  // forever — so if CC's hook plumbing broke mid-day, the sidebar would go
  // silent with no visible cause. When hook comes back, the next hook-event
  // sets the flag again on the session it touches.
  if (wasUp && !up) {
    for (const s of sessions.values()) {
      if (s._previewFromTranscript) s._previewFromTranscript = false;
    }
  }
});


function stampClaudeBackgroundTasks(tasks, prevTasks = [], now = Date.now(), firstSeenMap = null) {
  if (!Array.isArray(tasks)) return [];
  const prevById = new Map();
  if (Array.isArray(prevTasks)) {
    for (const item of prevTasks) {
      if (item && item.id && Number(item.startedAt) > 0) prevById.set(item.id, Number(item.startedAt));
    }
  }
  const terminalStatuses = ['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'killed'];
  return tasks.filter(Boolean).map(task => {
    const id = task.id ? String(task.id) : '';
    const status = String(task.status || '').toLowerCase();
    const remembered = id && firstSeenMap instanceof Map ? Number(firstSeenMap.get(id)) || 0 : 0;
    const existing = Number(task.startedAt) || remembered || (id ? prevById.get(id) : 0) || now;
    if (id && firstSeenMap instanceof Map) {
      if (terminalStatuses.includes(status)) {
        firstSeenMap.delete(id);
      } else {
        if (!remembered || (Number(task.startedAt) > 0 && Number(task.startedAt) < remembered)) {
          firstSeenMap.set(id, existing);
        }
        if (firstSeenMap.size > 64) {
          for (const [k, ts] of firstSeenMap) {
            if (now - ts > 24 * 3600_000 || firstSeenMap.size > 64) firstSeenMap.delete(k);
            if (firstSeenMap.size <= 64) break;
          }
        }
      }
    }
    return { ...task, startedAt: existing };
  });
}

function activeClaudeBackgroundTasks(tasks, now = Date.now()) {
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((task) => {
    const status = String(task && task.status || '').toLowerCase();
    if (!task || ['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'killed'].includes(status)) return false;
    const startedAt = Number(task.startedAt) || 0;
    if (startedAt > 0 && now - startedAt > BACKGROUND_STALE_MS) return false;
    return true;
  });
}

// 保持基线终端运行态口径：多个后台任务或非 shell 代理任务才挡前台收尾，单个后台 shell 不阻止回复收尾，
// 且统一受 6 小时过期上限约束，防止完成通知丢失后永久粘连运行中。
function claudeBackgroundKeepsRunning(tasks, now = Date.now()) {
  const active = activeClaudeBackgroundTasks(tasks, now);
  return active.length > 1 || active.some((task) => {
    const type = String(task && task.type || '').toLowerCase();
    return type !== 'shell' && type !== 'local_bash';
  });
}

// CodeAgent 的上下文圆环：公司 GLM 写进记录的 token 用量全是 0，按用量算不出来；
// CodeAgent 自己在屏幕右侧 Stats 面板一直显示「Context 32.7k (16%)」，每轮结束时读一次（core/codeagent-screen-stats.js）。
function applyCodeAgentScreenContext(session, sessionId) {
  let context = null;
  try {
    const lines = terminalActivityMonitor ? terminalActivityMonitor.extractLiveScreenLines(sessionId) : [];
    const stats = require('../core/codeagent-screen-stats');
    context = stats.parseCodeAgentContext(lines);
    // 同一面板里的额度：按会话用的账号（号池账号或个人账号）记一行（renderer/codeagent-quota-bar.js）。
    const credit = stats.parseCodeAgentCredit(lines);
    if (credit && typeof codeagentQuotaBar !== 'undefined') codeagentQuotaBar.update(credit, { account: session.codeagentPoolLabel || '个人账号' });
    // 用户自己在终端开着 /model 菜单时，菜单上方的用量表也记下来（不为取数主动发 /model）。
    const usage = require('../core/codeagent-usage-menu').parseCodeAgentUsageMenu(lines);
    if (usage) ipcRenderer.invoke('codeagent:usage-record', { key: session.codeagentPoolAccount || 'personal', label: session.codeagentPoolLabel || '个人账号', usage,
      ...(!require('../core/codeagent-usage-menu').hasModelTokens(usage) ? { menuLines: require('../core/codeagent-usage-menu').usageMenuLines(lines) } : {}) }).catch(() => {});
  } catch { context = null; }
  if (!context) return;
  session.contextUsed = context.contextUsed;
  session.contextPct = context.contextPct;
  session.contextEffectiveMax = context.contextEffectiveMax;
  if (sessionId === activeSessionId) updateActiveMetricsRow();
  if (typeof MeetingRoom !== 'undefined' && MeetingRoom.refreshSessionMetrics) MeetingRoom.refreshSessionMetrics(sessionId);
}

function onReplyCompleteFromHook(sessionId, completedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.status === 'dormant') return null;

  // v0.13 · P1 #5: Stop hook 500ms 去重窗口。CC 在 agent 子任务 / streaming
  // 抖动场景下偶尔会发两次 Stop，无去重导致 unread 计数加倍。
  const now = Date.now();
  if (session._lastStopHookTs && now - session._lastStopHookTs < 500) return null;

  // Fallback preview from xterm buffer — only matters when hook didn't supply
  // a transcript-sourced preview (very rare). Primary preview is written by
  // the hook-event handler directly from CC's JSONL.
  readTerminalPreview(sessionId);
  if (/^codeagent/.test(String(session.kind || ''))) applyCodeAgentScreenContext(session, sessionId);

  // "Claude is waiting for your input" — classify the tail of the AI's output.
  const w = isWaitingForUser(extractTailLines(sessionId, 40));

  // Stop hook IS the "AI finished replying" signal — fires once per Q&A turn.
  // Bump unread when the user hasn't actually seen the message: either this
  // session isn't the active one, OR the Hub window is unfocused (user alt-
  // tabbed away). The old check `sessionId !== activeSessionId` alone missed
  // the "focus lost, active-session reply lands, user returns with no badge"
  // case — matches the intermittent "有时候不提示" report.
  const isActive = sessionId === activeSessionId;
  // v0.13 · P0 #1: alt-tab 切回 Hub 的 0~500ms 窗口里 hasFocus() 仍是 false，
  // 但用户明明已经在看 → 不应弹红点。用 _lastWindowFocusAt 时间戳补缓冲。
  const focusOk = document.hasFocus() || (Date.now() - _lastWindowFocusAt < 500);
  const seenByUser = isActive && focusOk;
  const preview = buildReplyReadyPreview(
    options.lastAssistantMessage || w.text || session.lastOutputPreview,
    'Claude 回复完成，等你继续',
  );
  if (!(session._claudeBgFirstSeen instanceof Map)) session._claudeBgFirstSeen = new Map();
  const backgroundTasks = activeClaudeBackgroundTasks(
    stampClaudeBackgroundTasks(options.backgroundTasks, session._claudeBackgroundTasks, now, session._claudeBgFirstSeen),
    now,
  );
  const needsInput = !!w.waiting;
  const backgroundActive = claudeBackgroundKeepsRunning(backgroundTasks, now) && !needsInput;
  let liveRuntime = null;
  try {
    liveRuntime = terminalActivityMonitor
      ? classifySessionRuntimeFrame(session, terminalActivityMonitor.extractLiveScreenLines(sessionId))
      : null;
  } catch {}
  // Stop fires while Claude is still executing Stop hooks. If the current PTY
  // frame says “running stop hooks…”, that live strong evidence must beat the
  // foreground-response completion until the input-ready frame appears.
  // PTY：transcript 已经权威结束这一轮时，Stop hook 的状态行只是这轮的尾声，不能把它
  // 重新打开（审查 R4：多工具「完成 → 运行 → 完成」闪烁、授权场景 182 秒停在运行中）。
  const stopHooksActive = !needsInput && !backgroundActive
    && liveRuntime && liveRuntime.state === 'running'
    && !ptyTurnClosedAuthoritatively(session);
  const keepRuntimeActive = backgroundActive || stopHooksActive;
  const transition = applyReplyCompleted(session, {
    completedAt,
    text: preview,
    seenByUser,
    needsUserInput: needsInput,
    reason: w.reason,
    keepRunning: keepRuntimeActive,
  });
  if (!transition.applied) return null;
  const hookRaw = typeof options.lastAssistantMessage === 'string' ? options.lastAssistantMessage : '';
  const hookTruncated = hookTextTruncated(hookRaw);
  const fullCached = session._lastFullTranscriptReply;
  const hookPrefix = hookRaw.trimStart().slice(0, 60);
  const useCachedFull = !!(hookTruncated && fullCached && fullCached.text
    && Math.abs(transition.at - fullCached.at) <= 120_000
    && (!hookPrefix || fullCached.text.trimStart().startsWith(hookPrefix) || fullCached.text.length > hookRaw.length));
  const tierText = useCachedFull ? fullCached.text : (hookRaw || w.text || session.lastOutputPreview || preview);
  const tierTruncated = useCachedFull ? false : hookTruncated;
  noteReplyTier(session, tierText, transition.at, {
    silent: transition.silent,
    seen: seenByUser,
    truncated: tierTruncated,
  });
  session._lastStopHookTierMeta = {
    at: transition.at,
    seen: seenByUser,
    silent: transition.silent,
    truncated: tierTruncated,
  };
  clearSessionConnectionIssue(session, { render: false });
  session._lastStopHookTs = now;
  session._claudeBackgroundTasks = backgroundTasks;
  session._claudeSessionCrons = Array.isArray(options.sessionCrons) ? options.sessionCrons.slice(0, 20) : [];
  recordSessionArtifacts(session, options.lastAssistantMessage || w.text || session.lastOutputPreview || preview, transition.at);

  if (needsInput) {
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, transition.at);
    observeSessionRuntime(session, {
      state: RUNTIME_WAITING,
      source: 'claude-stop-needs-input',
      confidence: CONFIDENCE_STRONG,
      observedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      reason: w.reason || 'question',
      evidence: w.text || preview,
    });
  } else if (backgroundActive) {
    session._agentWorking = 'hook';
    session._runSource = 'semantic';
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: 'claude-background-tasks',
      confidence: CONFIDENCE_AUTHORITATIVE,
      // transcript 的终态可能先到一步，并以处理时刻记成「完成」。Stop 带来的后台任务
      // 清单是更新的事实，用处理时刻记，才不会被那条更早的完成当成过期观察丢掉。
      observedAt: Math.max(transition.at, Date.now()),
      startedAt: session.runStartedAt || session.lastRunStartedAt || transition.at,
      evidence: backgroundTasks.map(task => task.description || task.type || task.id).filter(Boolean).join('；'),
    });
  } else if (stopHooksActive) {
    session._agentWorking = 'pty';
    session._runSource = 'pty-semantic';
    observeSessionRuntime(session, {
      state: RUNTIME_RUNNING,
      source: `pty-${liveRuntime.reason || 'claude-stop-hooks'}`,
      confidence: CONFIDENCE_STRONG,
      observedAt: transition.at,
      startedAt: session.runStartedAt || session.lastRunStartedAt || transition.at,
      evidence: liveRuntime.evidence || 'Claude Code is still running Stop hooks',
    });
    if (session.agentRuntime === 'pty') scheduleClaudeStopHookResolution(sessionId, transition.at);
  } else {
    // Official Stop is the authoritative end of the foreground turn.
    session._agentWorking = null;
    session._runSource = null;
    disarmPtyBurstFallback(session, transition.at);
    observeSessionRuntime(session, {
      state: RUNTIME_COMPLETED,
      source: 'claude-stop',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: transition.at,
      completedAt: transition.at,
      startedAt: session.lastRunStartedAt || 0,
      evidence: preview,
    });
  }
  session.lastMessageTime = transition.at;
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return {
    completed: !needsInput && !backgroundActive && !stopHooksActive,
    waiting: needsInput,
    backgroundActive,
    stopHooksActive,
  };
}

function onClaudeNeedsInput(sessionId, observedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  markSessionNeedsUserInput(session, {
    reason: options.reason || 'claude-needs-input',
    text: options.text || null,
  });
  session._agentWorking = null;
  session._runSource = null;
  const transition = observeSessionRuntime(session, {
    state: RUNTIME_WAITING,
    source: options.reason || 'claude-needs-input',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt,
    startedAt: session.runStartedAt || 0,
    reason: options.reason || null,
    evidence: options.text || null,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return transition.applied;
}

function onClaudeStopFailure(sessionId, observedAt = Date.now(), options = {}) {
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  const at = Number(observedAt) || Date.now();
  const runStartedAt = Number(session.runStartedAt) || 0;
  if (runStartedAt > 0 && at >= runStartedAt) {
    session.lastRunStartedAt = runStartedAt;
    session.lastRunDurationMs = at - runStartedAt;
  }
  session.runStartedAt = null;
  session._agentWorking = null;
  session._runSource = null;
  session._claudeBackgroundTasks = [];
  clearSessionAttention(session);
  disarmPtyBurstFallback(session, at);
  const detail = String(options.errorDetails || options.lastAssistantMessage || options.error || 'Claude Code turn failed');
  session.lastError = detail.slice(0, 1000);
  session.lastMessageTime = at;
  const transition = observeSessionRuntime(session, {
    state: RUNTIME_FAILED,
    source: 'claude-stop-failure',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: at,
    startedAt: runStartedAt,
    completedAt: at,
    reason: options.error || 'unknown',
    evidence: detail,
  });
  if (typeof _updateStreamingIndicator === 'function') _updateStreamingIndicator(sessionId);
  scheduleSessionListRender();
  schedulePersist();
  return transition.applied;
}

function onClaudeNotification(sessionId, observedAt = Date.now(), options = {}) {
  const type = String(options.notificationType || '');
  const text = [options.title, options.message].filter(Boolean).join('：') || type;
  if (['permission_prompt', 'agent_needs_input', 'elicitation_dialog', 'elicitation_url_dialog', 'quota_auto_resume_stale'].includes(type)) {
    // PermissionRequest / 提问工具先到时已经带着具体的工具和命令；随后这条通用通知
    // （"Claude needs your permission"）不能把它冲掉。
    const current = sessions.get(sessionId);
    const truth = current ? getSessionRuntimeTruth(current) : null;
    if (truth && truth.state === RUNTIME_WAITING
        && ['claude-permission-request', 'pty-ask-user'].includes(truth.source) && truth.evidence) {
      return false;
    }
    return onClaudeNeedsInput(sessionId, observedAt, {
      reason: `claude-notification-${type}`,
      text,
    });
  }
  const session = sessions.get(sessionId);
  if (!session || session.status === 'dormant') return false;
  if (type === 'agent_completed' && Array.isArray(session._claudeBackgroundTasks)
      && session._claudeBackgroundTasks.length > 0) {
    session._claudeBackgroundTasks = [];
    return !!onReplyCompleteFromHook(sessionId, observedAt, {
      backgroundTasks: [],
      lastAssistantMessage: options.message || 'Claude 后台任务已完成',
    });
  }
  if (type === 'quota_auto_resume_fired') {
    clearSessionAttention(session);
    session._agentWorking = 'hook';
    session._runSource = 'semantic';
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_STARTING,
      source: 'claude-quota-auto-resume',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt,
      startedAt: observedAt,
      evidence: text,
    });
    scheduleSessionListRender();
    return transition.applied;
  }
  if (type === 'quota_auto_resume_disabled') {
    const transition = observeSessionRuntime(session, {
      state: RUNTIME_IDLE,
      source: 'claude-quota-auto-resume-disabled',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt,
      evidence: text,
    });
    scheduleSessionListRender();
    return transition.applied;
  }
  return false;
}

// --- Keyboard shortcuts ---
const terminalFontShortcutActive = () => !!document.activeElement?.closest('.xterm,.codex-backstage');
const keyboardShortcuts = createKeyboardShortcuts({
  document,
  ipcRenderer,
  clipboard,
  sessions,
  terminalCache,
  getActiveSessionId: () => sessionSplit?.focusedId() || activeSessionId,
  getCurrentFontSize: () => terminalFontShortcutActive() ? currentTerminalFontSize : currentFontSize,
  selectSession,
  escapeToHome,
  toggleSidebar,
  openTerminalSearch: () => openTerminalSearch(),
  openPreviewQuickOpen: () => openPreviewQuickOpen(),
  setFontSize: size => terminalFontShortcutActive() ? setTerminalFontSize(size) : setFontSize(size),
  closeSession: closeSessionAsSleep,
  createWorkspaceSession: (kind) => launchCenter.open('session', { kind }),
  copyText: text => clipboardController.copyText(text, { source: 'terminal-shortcut' }),
  getRecentFiles: () => previewPanel.getRecentFiles(),
  openFile: filePath => openPreviewPanel(filePath, { preview: true }),
  showMessage: message => showToast(message),
  // Ctrl+K 打开统一搜索（renderer/unified-search.js，下面挂载）；没挂上时返回 false，退回原命令面板。
  openUnifiedSearch: () => { if (!window.__unifiedSearch) return false; window.__unifiedSearch.toggle(); return true; },
});
keyboardShortcuts.init();
// Ctrl+鼠标滚轮：指针下是终端就调终端字号，其余（卡片、群聊、沉浸阅读）调阅读缩放，与 Ctrl+= / Ctrl+- 同一设置。
window.__hubZoomLabel = require('./ctrl-wheel-zoom').installCtrlWheelZoom({
  window, document,
  getReadingSize: () => currentFontSize, setReadingSize: setFontSize,
  getTerminalSize: () => currentTerminalFontSize, setTerminalSize: setTerminalFontSize,
}).label;
window.__hubEnterBatchSelect = sid => sessionListRenderer.enterSelectMode(sid);
window.__hubReturnToConversation = () => {
  // 清爽模式 / 技能页等二级页顶部「返回对话」统一收口（修 #3284 / #3310 / P1-2）：
  // 统一收起全部整页面板（含文件库、统一搜索、非公司版账号中心等），优先回到当前活跃会话或群聊，没有则回主页。
  flushAllComposerDraftsNow();
  try { window.hubWorkspaces?.close?.(); } catch {}
  try { require('./fullpage-hide').hideOtherFullPages(window); } catch {}
  try { memoryPanel?.close?.(); } catch {}
  try { capabilityPanel?.close?.(); } catch {}
  try { memoPanel?.close?.(); } catch {}
  try { accountCenterPanel?.close?.(); } catch {}
  try { fileManagerPanel?.close?.(); } catch {}
  setShellNavActive(null);
  if (activeSessionId && sessions.has(activeSessionId)) {
    const mrp = document.getElementById('meeting-room-panel');
    if (mrp) mrp.style.display = 'none';
    if (terminalPanelEl) {
      terminalPanelEl.style.display = '';
      terminalPanelEl.classList.remove('home-active');
    }
    sessionSplit?.sync?.();
    scheduleAppToolbarRefresh();
    focusSessionComposer(activeSessionId);
    return 'session';
  }
  if (activeMeetingId && meetings[activeMeetingId]) {
    const mrp = document.getElementById('meeting-room-panel');
    if (mrp) mrp.style.display = '';
    if (terminalPanelEl) {
      terminalPanelEl.style.display = 'none';
      terminalPanelEl.classList.remove('home-active');
    }
    sessionSplit?.sync?.();
    scheduleAppToolbarRefresh();
    return 'meeting';
  }
  if (btnHome) btnHome.click();
  else if (terminalPanelEl) {
    terminalPanelEl.style.display = '';
    terminalPanelEl.classList.add('home-active');
    scheduleAppToolbarRefresh();
  }
  return 'home';
};

// --- Context menus ---
// 哪些侧栏条目能归到目录里：群聊、团队负责人和独立会话；成员跟随所属群聊或团队，后台任务有自己的分组。
function sidebarFolderEntityKey(id) {
  if (meetings[id]) return 'meeting:' + id;
  const session = sessions.get(id);
  if (!session || require('./session-background-tasks').isBackgroundPurpose(session.purpose) || session.meetingId || Object.values(meetings).some(m => m.subSessions?.includes(id)) || window.__teamUi?.leadOf(id, sessions, meetings)) return null;
  return 'session:' + id;
}
// 多选菜单两种布局都有（Ctrl+点击多选，Issue #89）；拖到会话上挂成员只在 S2 下装。
sidebarBatch = require('./sidebar-batch-actions').createSidebarBatchActions({
  document, ipcRenderer, getSessions: () => sessions, getMeetings: () => meetings,
  folderEntityKey: sidebarFolderEntityKey, sidebarArchive: sidebarArchiveController, listEl: sessionListEl,
  getSelected: () => sessionListRenderer.selectedIds(),
  selectMany: ids => sessionListRenderer.selectMany(ids),
  clearSelection: () => sessionListRenderer.clearSelection(),
  dropSelection: ids => sessionListRenderer.dropSelection(ids),
  isSelectMode: () => sessionListRenderer.isSelectMode(),
  getVisibleIds: () => sessionListRenderer.visibleSelectableIds(),
  // 与右键「永久删除」、换场景收起空会话相同的善后：主进程按进程结束发来的 session-closed 会把它标成「进程已退出」留在左侧，这里一并清掉。
  afterDeleted: sid => {
    require('./card-edit-resend').clearStoppedTurns(localStorage, sid);
    releaseClosedSessionView(sid);
    finishClosedSession(sid);
    schedulePersist();
  },
  afterChange: () => renderSessionList(),
  confirm: (message, options) => require('./ui-feedback').confirmHubAction(message, { document, ...options }),
  notify: (message, level, actions = []) => require('./ui-feedback').showHubNotice({ document, key: 'sidebar-batch', level: level || 'info', text: message, timeoutMs: 15000, actions }),
  openTrash: () => require('./meeting-trash-panel').open({ document, ipcRenderer }),
  isBackground: s => require('./session-background-tasks').isBackgroundPurpose(s?.purpose),
});
sidebarBatch.mountBar(sessionListEl);
sidebarS2Team = require('./sidebar-s2.js').createS2TeamActions({
  document, ipcRenderer, getSessions: () => sessions,
  extraItems: ids => sidebarBatch.menuItems(ids),
  dragHint: sidebarS2On,
  notify: (message, level) => showToast(message, level || 'info'),
  confirm: (message, options) => require('./ui-feedback').confirmHubAction(message, { document, ...options }),
  openLauncher: () => launchCenter.open('session', { kind: 'codeagent' }),
  getSelected: () => sessionListRenderer.selectedIds(),
  clearSelection: () => sessionListRenderer.clearSelection(),
});
require('./sidebar-folder-drag').attachSidebarFolderDrag({
  listEl: sessionListEl, sidebarFolders: sidebarFoldersController, folderEntityKey: sidebarFolderEntityKey,
  notify: message => showToast(message, 'error'),
  // S2：拖到某个 CodeAgent 会话上 = 挂到它下面当成员（先确认）。
  sessionDrop: sidebarS2On && sidebarS2Team ? { canDrop: sidebarS2Team.canDrop, drop: sidebarS2Team.drop } : null,
});
// 定时发送（Issue #18 #27）：右键「定时发送…」和设置菜单「⏰ 定时发送任务」共用一个对话框。
const scheduledPromptsUi = require('./scheduled-prompts-ui').createScheduledPromptsUi({ document, ipcRenderer,
  toast: (message, level) => require('./groupchat-fork-ui.js').showForkToast(document, message, level) });
document.getElementById('options-scheduled-prompts')?.addEventListener('click', (event) => {
  event.stopPropagation();
  const optionsMenu = document.getElementById('options-menu');
  if (optionsMenu) optionsMenu.style.display = 'none';
  void scheduledPromptsUi.open({ tab: 'list' });
});
const sessionContextMenu = createSessionContextMenuController({
  document,
  window,
  // 删掉一个会话后的界面收尾：与 session-closed 同一套（正看着的会话被删回主页，视图与缓存一并释放）。
  afterSessionDeleted: sid => { releaseClosedSessionView(sid); finishClosedSession(sid); schedulePersist(); },
  contextMenuEl,
  openSchedule: target => { void scheduledPromptsUi.open({ target, tab: 'new' }); },
  requestRename: requestSessionRename,
  sidebarFolders: sidebarFoldersController,
  sidebarArchive: sidebarArchiveController,
  enterBatchSelect: sid => sessionListRenderer.enterSelectMode(sid),
  folderEntityKey: sidebarFolderEntityKey,
  sessions,
  meetings,
  ipcRenderer,
  copyText: (text, options) => clipboardController.copyText(text, options),
  getActiveSessionId: () => activeSessionId,
  setActiveSessionId: (value) => { activeSessionId = value; },
  getActiveMeetingId: () => activeMeetingId,
  setActiveMeetingId: (value) => { activeMeetingId = value; },
  closeMeetingPanel: () => { if (typeof MeetingRoom !== 'undefined') MeetingRoom.closeMeetingPanel(); },
  emptyStateEl,
  renderSessionList: scheduleSessionListRender,
  schedulePersist,
  wakeDormantSession: (sessionId) => resumeDormantSession(sessionId, { forceScrollBottom: true }),
  restartSession: sessionId => restartSessionInPlace(sessionId),
  // 群聊分支建出新群聊/新成员后，直接把用户带到那间房里。
  selectMeeting: (meetingId) => { void selectMeeting(meetingId); },
});
sessionContextMenu.init();
const openContextMenu = sessionContextMenu.open;
const closeContextMenu = sessionContextMenu.close;

const terminalContextMenu = createTerminalContextMenuController({
  document,
  window,
  termCtxMenuEl,
  copyText: (text, options) => clipboardController.copyText(text, options),
  openPreviewPanel: (target) => openPathInHub(target, {
    cwd: getSessionCwd(activeSessionId),
    requireExistsForRel: false,
  }).catch((error) => {
    showPreviewNotice(`预览失败：${String(error && error.message || error)}`, 'error');
  }),
});
terminalContextMenu.init();
const openTerminalContextMenu = terminalContextMenu.open;
const closeTerminalContextMenu = terminalContextMenu.close;

const cardSelectionContextMenu = createCardSelectionContextMenuController({
  document,
  window,
  menuEl: document.getElementById('card-selection-context-menu'),
  clipboard,
  copyText: (text, options) => clipboardController.copyText(text, options),
  expandText: pasteChips.expandPasteMarkers,
  markdown: require('./markdown-copy'),
  quoteText: (text, card) => quoteCardIntoComposer(card, text, { partial: true }),
});
cardSelectionContextMenu.init();
// 选中卡片正文后浮出「引用」。只认消息卡片（.turn-card）的正文，输入框、终端、预览里不出现。
// 公司版保留选区的 Markdown 格式（加粗、列表、代码），转换失败时退回纯文本。
const cardSelectionQuote = cardQuote.createSelectionQuoteButton({
  document, window,
  findCard: node => {
    const card = node.closest && node.closest('.msg-overlay .turn-card');
    return card && node.closest('.turn-body') ? card : null;
  },
  readSelection: () => require('./markdown-copy').selectionToMarkdown(window),
  onQuote: (card, text) => quoteCardIntoComposer(card, text, { partial: true }),
});
cardSelectionQuote.init();
// 卡片划词「问一下」（2026-12-21，card-selection-ask.js）：贴在「❝ 引用」左边，正文、思考块、代码块都可用；
// 问一下抽屉由 session-list-renderer 挂载（window.__askAsideUi），不可用时不浮出。
try {
  require('./card-selection-ask.js').createCardSelectionAskButton({
    document, window,
    quoteController: cardSelectionQuote,
    getCardSessionId: card => (card && card.dataset && card.dataset.sessionId)
      || (card && card.closest && card.closest('[data-split-secondary]') ? sessionSplit?.secondary()?.sessionId : activeSessionId) || null,
    readSelection: () => require('./markdown-copy').selectionToMarkdown(window),
  }).init();
} catch (error) { console.warn('[card-selection-ask] 未加载：', error && error.message); }

const pathLinkContextMenu = createPathLinkContextMenuController({
  document,
  window,
  menuEl: document.getElementById('path-link-context-menu'),
  clipboard,
  copyText: (text, options) => clipboardController.copyText(text, options),
  shell,
  ipcRenderer,
  normalizeLocalPathForOpen: _normalizeLocalPathForOpen,
  getSessionCwd,
  getActiveSessionId: () => activeSessionId,
  getActiveCwd: () => getActiveFileManagerContext()?.cwd || getActivePreviewCwd(),
  openFileManager: async (target, cwd) => {
    const stat = await fs.promises.stat(target);
    const directory = stat.isDirectory() ? target : require('path').dirname(target);
    return openPathInHub(directory, { cwd, requireExistsForRel: false, throwOnError: true });
  },
});
pathLinkContextMenu.init();

// --- Terminal in-buffer search (Ctrl+F) ---
const terminalSearch = createTerminalSearch({
  document,
  getActiveSessionId: () => sessionSplit?.focusedId() || activeSessionId,
  getTerminalCache: () => terminalCache,
  getTranscriptRoot: () => {
    if (activeMeetingId) return document.querySelector('#meeting-room-panel .mr-gc-messages');
    if (sessionSplit?.isSecondaryFocused()) {
      const pane = sessionSplit.secondary();
      return pane.mode() === 'card' ? pane.overlay : document.querySelector('.split-secondary .cb-viewport');
    }
    if (!activeSessionId) return null;
    return currentView === 'card' ? document.getElementById('msg-overlay') : document.querySelector('#terminal-panel .cb-viewport');
  },
  // 卡片视图 Ctrl+F 搜整个会话（含还没加载的更早记录），命中在更早部分时自动加载到那附近。只管主区卡片；群聊、分屏副窗照旧只搜已显示的。
  historySearch: require('./card-history-search').createCardHistorySearch({
    activeCardSession: () => (activeMeetingId || sessionSplit?.isSecondaryFocused() || currentView !== 'card' || !activeSessionId) ? null : sessions.get(activeSessionId) || null,
    pager: cardHistoryPager,
    container: () => document.getElementById('msg-overlay'),
    invoke: (channel, args) => ipcRenderer.invoke(channel, args),
  }),
});
terminalSearch.init();
const openTerminalSearch = terminalSearch.open;
const closeTerminalSearch = terminalSearch.close;
// --- Sidebar collapse ---
const SIDEBAR_KEY = 'claude-hub-sidebar-collapsed';
function applySidebarCollapsed(collapsed) {
  appContainerEl.classList.toggle('sidebar-collapsed', collapsed);
  // 箭头方向：折叠态 ❯（朝右暗示展开），展开态 ❮（朝左暗示折叠回去）
  if (btnExpandEl) btnExpandEl.textContent = collapsed ? '❯' : '❮';
  // After CSS transition, refit active xterm so it claims the new width.
  setTimeout(() => {
    const cached = terminalCache.get(activeSessionId);
    if (!cached) return;
    scheduleFitAndResizeTerminal(activeSessionId, cached, { force: true });
  }, 200);
}
const initialCollapsed = localStorage.getItem(SIDEBAR_KEY) === '1';
applySidebarCollapsed(initialCollapsed);
function toggleSidebar() {
  if (window.__paperLayout?.locate()) return;
  const next = !appContainerEl.classList.contains('sidebar-collapsed');
  saveLocalSetting(SIDEBAR_KEY, next ? '1' : '0');
  applySidebarCollapsed(next);
}
btnExpandEl.addEventListener('click', toggleSidebar);
// 整区面板（投研）打开时临时折叠 session 列表、离开时恢复：只改外观，不写 localStorage，
// 所以不会改掉你自己设的「折叠 / 展开」偏好（2026-09-27 用户：打开投研时左侧 session 列表应当折叠）。
window.__hubSidebar = {
  collapseForPanel: () => applySidebarCollapsed(true),
  restore: () => applySidebarCollapsed(localStorage.getItem(SIDEBAR_KEY) === '1'),
};

const shellController = createShellController({
  document,
  menuEl,
  resumeMenuEl: null,
  contextMenuEl,
  termCtxMenuEl,
  terminalCache,
  terminalPanelEl,
  emptyStateEl,
  closeTerminalSearch: () => closeTerminalSearch(),
  closePreviewPanel: () => closePreviewPanel(),
  closeMeetingPanel: () => { if (typeof MeetingRoom !== 'undefined') MeetingRoom.closeMeetingPanel(); },
  setActiveSessionId: (value) => { activeSessionId = value; },
  setActiveMeetingId: (value) => { activeMeetingId = value; },
  applySidebarCollapsed,
  preserveAndClearTerminalPanel,
  applyViewMode,
  renderSessionList,
  suspendTerminalRenderer: (cached) => unloadGpuRenderer(cached),
});
function escapeToHome() {
  // 离开会话回主页前先刷盘所有可见输入框草稿，防止隐藏后丢字（修 #3324 / P0-2）。
  flushAllComposerDraftsNow();
  // 回主页也算「点了别处」：唤醒中、正在打开的会话完成后不再把人拉回来（第 3 轮审查）。
  try { sessionOpenIntent += 1; } catch (_) { /* 启动早期 */ }
  window.hubWorkspaces?.close();
  if (window.__xresearchHide) window.__xresearchHide();
  if (window.__studyHide) window.__studyHide();
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__avatarHide?.(); window.__weclawHide?.(); window.__qingzhouHide?.(); window.__skillPlazaHide?.(); window.__communityHide?.(); window.__welinkBlackboardHide?.(); window.__teammatesHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.(); window.__webWorkspaceHide?.(); window.__annualBadgesHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__companyRoomsHide?.(); window.__profileHide?.();
  window.__rulesHide?.(); // 独立页面互斥
  window.__codeagentAccountsHide?.(); // Token 页也要收：Ctrl+Alt+Home、指令面板「回到主界面」、点会议通知回主页时它原来会盖在上面（12-16 浮层扫描）
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
  if (fileManagerPanel) fileManagerPanel.close();
  shellController.escapeToHome();
  window.__paperLayout?.returnHome();
  setShellNavActive('home');
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  if (homeWorkbench) homeWorkbench.render({ force: true });
}
// 2026-05-16 maintainer：外部 HTTP 救援入口 — main.js POST /api/escape-home 通过这个 IPC 触发
// （右下角可见的 🏠 按钮已于 2026-06-28 移除，仅保留此救援后门 + Ctrl+Alt+Home 快捷键）
ipcRenderer.on('escape-home', escapeToHome);

// 与原会话列表、启动中心和工具栏共用选中状态。新外观不接管分屏、终端或其他页面。
try {
  window.__paperLayout = require('./paper-layout').mount({
    document, window, ipcRenderer, launchCenter, showToast, droppedFilePath,
    readText: readContenteditablePlainText, currentView: currentAppToolbarView,
    current: () => activeMeetingId ? { type: 'meeting', id: activeMeetingId }
      : activeSessionId ? { type: 'session', id: activeSessionId } : null,
    available: target => target.type === 'meeting' ? !!meetings[target.id] : sessions.has(target.id),
    select: target => target.type === 'meeting' ? selectMeeting(target.id) : selectSession(target.id, { fromSidebar: true }),
    search: () => openSearchModal({ query: '' }),
    showSidebar: () => applySidebarCollapsed(false),
    reflow: () => { homeWorkbench?.render(); scheduleSessionListRender(); refitOpenTerminals(); },
  });
} catch (error) { console.error('[paper-layout] 初始化失败，保留原布局', error); }

const { createConfigModalController } = require('./config-modal.js');
function getActiveCompletionNotificationTarget() {
  const focusedId = getFocusedSessionId();
  if (focusedId) {
    const session = sessions.get(focusedId);
    return session ? { type: 'session', ...session } : null;
  }
  if (activeMeetingId) {
    const meeting = meetings[activeMeetingId];
    return meeting ? { type: 'meeting', ...meeting } : null;
  }
  return null;
}
const configModal = createConfigModalController({
  document,
  ipcRenderer,
  providerModes,
  renderAccountUsage,
  applyCardDisplaySettings: applyHubCardDisplaySettings,
  getNotificationTarget: getActiveCompletionNotificationTarget,
});
// 助理桌宠：配置里的开关与角色，以及「点桌宠打开助理」的入口事件（hub-pet:open-assistant）。
try { require('./hub-pet/hub-settings.js').mountHubPetSettings({ document, window, ipcRenderer }); } catch (error) { console.warn('[hub-pet] settings mount failed:', error && error.message); }
// 设置「资源与后台」页（低开销模式总开关、各后台功能的开关与当前占用）、底栏「网速 关」入口、老用户升级的一次性提示。
try { require('./background-features.js').mountBackgroundFeatures({ document, window, ipcRenderer, openConfigModal: options => configModal.open(options), showMessage: message => showToast(message) }); } catch (error) { console.warn('[background-features] mount failed:', error && error.message); }
const accountCenterPanel = require('../core/distribution').target === 'company'
  ? require('./codeagent-accounts-page').createCodeagentAccountsPage({
    document, window, ipcRenderer, configModal,
    closeOtherPanels: () => { flushAllComposerDraftsNow(); launchCenter.close(); window.hubWorkspaces?.close(); window.__cloudHide?.(); memoryPanel.close(); capabilityPanel.close(); },
    notify: message => showToast(message),
    openSession: id => launchCenter.open('session', { kind: 'codeagent', ...(id === 'personal' ? { codeagentAccount: 'personal' } : { codeagentPoolPick: id }) }),
  })
  : require('./account-center-panel').createAccountCenterPanel({
  document, ipcRenderer, escapeHtml, configModal, closeOtherPanels: () => { flushAllComposerDraftsNow(); launchCenter.close(); window.hubWorkspaces?.close(); window.__cloudHide?.(); memoryPanel.close(); capabilityPanel.close(); },
  resumeLaunch: () => launchCenter.open(launchCenter.getActiveIntent(),{preserveDraft:true}),
  hasLaunchDraft: () => launchCenter.getActiveIntent()==='session' && menuEl.style.display!=='none',
  notify: message => showToast(message),
  openLoginSession: async id => {
    if (!sessions.has(id)) { const session = (await ipcRenderer.invoke('get-sessions')).find(s => s.id === id); if (session) sessions.set(id,session); }
    if (sessions.has(id)) { await selectSession(id,{focusTerminal:true}); terminalCache.get(id)?.terminal.focus(); }
  },
});
window.hubWorkspaces = require('./hub-workspaces').createHubWorkspaces({
  document, window, memory: memoryPanel, capabilities: capabilityPanel, memo: memoPanel,
  beforeOpen: () => { flushAllComposerDraftsNow(); accountCenterPanel.close(); window.__assistantHide?.(); window.__cloudHide?.(); },
  search: { open: pastSessionModals.openSearchModal, close: pastSessionModals.closeSearchModal },
});
const assistantPanel = require('./assistant-panel').createAssistantPanel({
  document, ipcRenderer,
  closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); window.__cloudHide?.(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
  getSession: sessionId => sessions.get(sessionId),
  getActiveSessionId: () => activeSessionId,
  showMessage: message => showToast(message),
  openSession: async (sessionId, session) => {
    if (!sessions.has(sessionId)) {
      const current = session || (await ipcRenderer.invoke('get-sessions')).find(item => item.id === sessionId);
      if (!current) throw new Error('助理会话暂未出现在当前 Hub，请刷新后重试');
      sessions.set(sessionId, current); renderSessionList();
    }
    // Carry a draft from the retired assistant composer into the ordinary one.
    // Persist the combined text before dropping its old key.
    try {
      const old = localStorage.getItem('hub.assistant.chat-draft');
      if (old) {
        const current = floatingInputDrafts.get(sessionId) || localStorage.getItem('codex-native-draft:'+sessionId) || '';
        const combined = current === old || current.endsWith('\n\n' + old) ? current : current ? current + '\n\n' + old : old;
        localStorage.setItem('codex-native-draft:'+sessionId, combined);
        floatingInputDrafts.set(sessionId, combined);
        localStorage.removeItem('hub.assistant.chat-draft');
      }
    } catch (error) {
      console.warn('[assistant-draft] migration deferred, original kept:', error.message); // 提示盘点 T55：原内容已保留，不再每次启动都弹
    }
    await selectSession(sessionId, { forceScrollBottom: true, splitBypass: true });
  },
});
window.__assistantHide = () => assistantPanel.close();
// 统一搜索点备忘：打开助理页的「备忘」视图并选中那条（备忘来自个人助理，不是公司助理）。
window.__assistantShowMemos = id => assistantPanel.showMemos(id);
// 发行目标关掉了助理（公司版）：左侧「助理」入口不显示，主进程也没有启动助理服务。
if (!require('../core/distribution').featureEnabled('assistant')) {
  const assistantNav = document.getElementById('btn-assistant');
  if (assistantNav) assistantNav.style.display = 'none';
}
window.__assistantSync = session => assistantPanel.syncSession(session);
async function openSessionById(sessionId) {
  if (!sessions.has(sessionId)) {
    const current = (await ipcRenderer.invoke('get-sessions')).find(item => item.id === sessionId);
    if (!current) throw new Error('这个会话没在当前 Hub 打开：请在左侧会话栏的历史里找回');
    sessions.set(sessionId, current); renderSessionList();
  }
  await selectSession(sessionId, { forceScrollBottom: true, splitBypass: true });
}
window.__hubOpenSession = openSessionById;
window.__hubToast = message => showToast(message);
// 失败类提示（批 D）：走报错条（停留更久、写明原因），不弹模态框。
window.__hubErrorToast = message => showToast(message, 'error');
// 公司版「助理」页（2026-10-16）：每日简报 + 对话 + 提醒；只在公司版启用（core/company-assistant/gate.js）。
if (require('../core/company-assistant/gate').companyAssistantEnabled()) {
  // 左侧只留一个「助理」：公司版本来就关着旧助理（features.assistant=false）；隔离测试用开关打开公司助理时也一并藏起旧入口。
  const oldAssistantNav = document.getElementById('btn-assistant');
  if (oldAssistantNav) oldAssistantNav.style.display = 'none';
  try {
    let companyMeetingPage, companyPptPage;
    let companyRoomsPage;
    const companyAssistantPage = require('./company-assistant-page').createCompanyAssistantPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
      openSession: openSessionById,
      openMeeting: () => companyMeetingPage.open(),
      openPpt: () => companyPptPage.open(),
    });
    companyMeetingPage = require('./company-meeting-layout').createMeetingLayout({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
      openSession: openSessionById,
    });
    companyRoomsPage = require('./company-rooms-page').createCompanyRoomsPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__companyRoomsHide = () => companyRoomsPage.close();
    window.__companyMeetingHide = () => companyMeetingPage.close();
    window.__companyAssistantHide = () => companyAssistantPage.close();
    // 「年度徽章」（年末限定，2026-12-22）：独立页签；非年末季入口收起，助理页头的按钮照旧能打开。
    const annualBadgesPage = require('./annual-badges-page').createAnnualBadgesPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => {
        flushAllComposerDraftsNow();
        window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close();
        require('./fullpage-hide').hideOtherFullPages(window, '__annualBadgesHide');
      },
      showMessage: message => showToast(message),
    });
    window.__annualBadgesHide = () => annualBadgesPage.close();
    window.__annualBadgesShow = () => annualBadgesPage.open();
    companyPptPage = require('./company-ppt-page').createCompanyPptPage({
      document, window, ipcRenderer, openSession: id => selectSession(id, { forceScrollBottom: true }), hasSession: id => sessions.has(id),
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__companyPptHide = () => companyPptPage.close();
  } catch (error) { console.warn('[company-assistant] 助理页未启动：', error.message); }
}
// 公司版「论坛」页（2026-10-18）：稼先社区、心声社区今天的热帖 + AI 摘要；只在公司版启用（core/company-forum/gate.js）。
if (require('../core/company-forum/gate').companyForumEnabled()) {
  try {
    const companyForumPage = require('./company-forum-page').createCompanyForumPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__companyForumHide = () => companyForumPage.close();
  } catch (error) { console.warn('[company-forum] 论坛页未启动：', error.message); }
}
// 公司版「考勤」页（2026-11-07）：打卡记录、加班统计、80 小时红线与年度统计；只在公司版启用（core/company-attendance/gate.js），默认关、可选功能里开。
if (require('../core/company-attendance/gate').companyAttendanceEnabled()) {
  try {
    const companyAttendancePage = require('./company-attendance-page').createCompanyAttendancePage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__companyAttendanceHide = () => companyAttendancePage.close();
  } catch (error) { console.warn('[company-attendance] 考勤页未启动：', error.message); }
}
// 「文件库」页 + 顶栏「统一搜索」（2026-12-11，方案 A 鸿蒙三栏）：数据来自主进程 filelib:* / unisearch:*（IPC 契约 v1）。
// 不设可选开关（开箱即用）；服务没就绪时两处都显示原因和专用搜索入口，不影响其他功能。
try {
  const filelibClient = require('./filelib-client').createFilelibClient({ ipcRenderer });
  const closeOthers = () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); };
  const { shell: electronShell } = require('electron');
  // 按会话 key（core/session-search-sources.js：hub:<id> / claude:<p>:<sid> / codex:<scope>:<sid>）找到本机会话并打开；找不到就用会话搜索按标题找。
  const findSessionByKey = key => {
    const parts = String(key || '').split(':');
    const sid = parts[parts.length - 1];
    if (parts[0] === 'hub') return sessions.get(sid) || null;
    for (const s of sessions.values()) {
      if (!s || s.meetingId) continue;
      if (parts[0] === 'claude' && s.ccSessionId === sid) return s;
      if (parts[0] === 'codex' && s.codexSid === sid) return s;
    }
    return null;
  };
  const openSessionKey = async (key, title) => {
    const found = findSessionByKey(key);
    try {
      if (found) { await openGlobalSearchHit({ hubSessionId: found.id }); return; }
      if (String(key).startsWith('meeting:')) { await openGlobalSearchHit({ provider: 'meeting', meetingId: String(key).slice(8) }); return; }
    } catch (error) { showToast('会话没打开：' + error.message); return; }
    openSearchModal({ query: title || '' });
  };
  const openSessionHit = async (payload, hit) => {
    try {
      if (payload && (payload.hubSessionId || payload.nativeSessionId || payload.meetingId)) { await openGlobalSearchHit(payload, { focus: true, query: payload.query }); return; }
      if (payload && (payload.sessionKey || payload.key)) { await openSessionKey(payload.sessionKey || payload.key, payload.title || hit?.title); return; }
    } catch (error) { showToast('会话没打开：' + error.message); return; }
    openSearchModal({ query: hit?.title || '' });
  };
  // 「拖进新会话」：打开新建会话，新会话的输入框一出现就把文件路径放进草稿（5 分钟内有效，不自动发送）。
  let pendingFilesForNewSession = null;
  ipcRenderer.on('session-created', (_e, data) => {
    const pending = pendingFilesForNewSession;
    const id = data?.session?.id || data?.id;
    if (!pending || !id || Date.now() - pending.at > 5 * 60 * 1000) return;
    pendingFilesForNewSession = null;
    const t0 = Date.now();
    const tryAdd = () => {
      const bar = [...document.querySelectorAll('.floating-input-bar')].find(node => node.dataset.sessionId === id);
      if (bar) { try { addFilePathsToConversation(pending.paths, id); showToast('文件路径已放进新会话的输入框，确认后再发送'); } catch (error) { showToast(error.message); } return; }
      if (Date.now() - t0 < 8000) setTimeout(tryAdd, 200); else showToast('新会话的输入框没出现，文件没带上：可以把文件拖到输入框里');
    };
    setTimeout(tryAdd, 120);
  });
  const sendToNewSession = async paths => { pendingFilesForNewSession = { paths, at: Date.now() }; launchCenter.open('session'); showToast('选好模型新建会话后，文件会自动放进输入框'); };
  const openInHubPreview = filePath => openPreviewPanel(filePath, { preview: true });
  const fileLibraryPage = require('./file-library-page').createFileLibraryPage({
    document, window, ipcRenderer, client: filelibClient, closeOtherPanels: closeOthers, showMessage: message => showToast(message),
    openSessionKey, openInHubPreview, sendToNewSession,
    copyText: text => clipboardController.copyText(text, { source: 'file-library' }),
    openNewSession: () => launchCenter.open('session'),
    openUnifiedSearch: (q, { full } = {}) => { if (full) window.__unifiedSearch?.openResults(q); else window.__unifiedSearch?.open(q); },
  });
  window.__fileLibraryHide = () => fileLibraryPage.close();
  window.__fileLibrary = fileLibraryPage;
  window.__unifiedSearch = require('./unified-search').createUnifiedSearch({
    document, window, ipcRenderer, client: filelibClient, showMessage: message => showToast(message),
    paletteItems: q => keyboardShortcuts.paletteItems(q),
    openSessionHit, openSessionSearch: q => openSearchModal({ query: q || '' }),
    openFileLibrary: q => { void fileLibraryPage.open({ q }); },
    openInHubPreview, closeOtherPanels: closeOthers,
  });
} catch (error) { console.warn('[filelib] 文件库 / 统一搜索未启动：', error.message); }
// 公司版「门户」页已于 2026-12-10 删除（用户：不需要了）：门户待办的后台数据保留，显示在助理页总览「待办」、简报尾栏和 portal_todo 工具里。
// 「个人」页（2026-11-12）：左栏底部「主题」上方的头像入口，点开看身份、等级、成就与桌宠伙伴。
try {
  const profilePage = require('./profile-page').createProfilePage({
    document, window, ipcRenderer,
    closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
    showMessage: message => showToast(message),
  });
  window.__profileHide = () => profilePage.close();
  window.__profileOpen = () => profilePage.open();
} catch (error) { console.warn('[profile] 个人页未启动：', error.message); }
// 「社区」页（2026-11-24）：左栏「社区」分组里的入口，看在线人数和匿名排行榜；只在公司版启用。
if (require('../core/distribution').target === 'company') {
  try {
    const communityPage = require('./community-page').createCommunityPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
    });
    window.__communityHide = () => communityPage.close();
    window.__communityOpen = () => communityPage.open();
  } catch (error) { console.warn('[community] 社区页未启动：', error.message); }
}
// 「WeLink (Beta)」公共黑板（2026-11-26）：左栏「社区」分组里的入口，看本机各功能共用的 WeLink 登录、限流与调用情况；只在公司版启用。
if (require('../core/distribution').target === 'company') {
  try {
    const welinkBlackboardPage = require('./welink-blackboard-page').createWelinkBlackboardPage({
      document, window, ipcRenderer,
      closeOtherPanels: () => { flushAllComposerDraftsNow(); window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close(); },
      showMessage: message => showToast(message),
    });
    window.__welinkBlackboardHide = () => welinkBlackboardPage.close();
    window.__welinkBlackboardOpen = () => welinkBlackboardPage.open();
  } catch (error) { console.warn('[welink-blackboard] 公共黑板页未启动：', error.message); }
}
// AI 网页会话与圆桌群聊（2026-10-25 起，2026-12-07 接入左侧栏圆桌父子树、双栏分屏与去网页深聊）。
let hubWebSessionsUi = null;
let hubWebRoundtableUi = null;
async function executeWebChatHandoff({ userText = '', assistantText = '', entries = null } = {}) {
  const handoff = require('../core/web-chat-handoff').buildWebChatHandoff({ userText, assistantText, entries });
  if (!handoff.ok) {
    showPreviewNotice(handoff.notice, 'error');
    return handoff;
  }
  const copied = await clipboardController.copyText(handoff.text, { source: 'web-handoff', silent: true });
  if (!copied || copied.ok === false) {
    showPreviewNotice('复制失败，请重试。', 'error');
    return { ok: false };
  }
  // 文字提示信息安全（非模态轻提示，不弹锁屏框、不抢焦点）
  showToast(handoff.notice);
  // 若已开二分屏且右屏为圆桌（草稿为空）则预填草稿；若尚未分屏但用户已打开过网页/圆桌，则顺手在右分屏露出最近网页方便直接 Ctrl+V
  try {
    const sec = sessionSplit?.secondary?.();
    if (sec && typeof sec.fillDraft === 'function') {
      sec.fillDraft(handoff.text);
    } else if (sec && String(sec.sessionId || '').startsWith('web:')) {
      sec.focus?.();
    } else if (sessionSplit && sessionSplit.layout() === 'single') {
      const rtTables = hubWebRoundtableUi?.state?.()?.tables || [];
      const webItems = (hubWebSessionsUi?.state?.()?.items || []).filter(i => i.customTitle !== '命令行代问');
      const preferred = webItems[0] ? ('web:' + webItems[0].id) : (rtTables[0] ? ('wrt:' + rtTables[0].id) : '');
      if (preferred) {
        await sessionSplit.setLayout('two');
        await sessionSplit.route(preferred, 'right');
      }
    }
  } catch (err) { console.warn('[web-handoff] 分屏联动跳过：', err?.message); }
  return handoff;
}
try {
  hubWebSessionsUi = require('./web-sessions-ui').createWebSessionsUi({
    document, window, ipcRenderer,
    beforeShow: () => { escapeToHome(); setShellNavActive(null); },
    openLaunchCenter: intent => launchCenter.open(intent),
    closeLaunchCenter: () => launchCenter.close(),
    showToast: message => showToast(message),
    openRoundtable: options => hubWebRoundtableUi?.open(options),
    getRoundtableUi: () => hubWebRoundtableUi,
    routeSplitSelection: splitId => {
      if (sessionSplit?.routesSelection()) {
        void sessionSplit.route(splitId);
        return true;
      }
      return false;
    },
    onSessionClosed: splitId => sessionSplit?.closed?.(splitId),
    openSplit: async id => { if (!sessionSplit) throw new Error('当前窗口没有启用二分屏'); await sessionSplit.setLayout('two'); await sessionSplit.route('web:' + id, 'right'); },
    // 启动中心「AI 网页」选二分屏时的前置检查：返回不能分屏的人话原因，空串表示可以（2026-12-10 审查 P1-1）。
    splitBlocker: () => {
      const where = currentAppToolbarView();
      if (!activeSessionId || where === '主页') return '二分屏要左边有一个打开着的会话：先进入一个会话再用，或改选「在 Hub 里打开」';
      if (where) return `现在停在「${where}」页面，二分屏只在会话里可用：先切回一个会话，或改选「在 Hub 里打开」`;
      return '';
    },
  });
  try {
    hubWebRoundtableUi = require('./web-roundtable-ui').createWebRoundtableUi({
      document, window, ipcRenderer,
      beforeShow: () => { escapeToHome(); setShellNavActive(null); },
      afterShow: () => { hubWebSessionsUi?.refreshList?.(); refreshAppToolbar(); },
      afterLeave: () => { hubWebSessionsUi?.refreshList?.(); setShellNavActive('home'); refreshAppToolbar(); },
      openWebSession: id => void hubWebSessionsUi.open(id),
      showToast: message => showToast(message),
      copyText: text => clipboardController.copyText(text),
      onSessionClosed: splitId => sessionSplit?.closed?.(splitId),
      // 「交给 CodeAgent」（2026-12-13）：走现成的新建会话窗口（与「改用 Claude Code 继续」同一条路），建好后 handoffDraft 放进输入框、不发送。
      openNewSession: options => {
        if (!window.WorkspaceController?.openNewSessionModal) throw new Error('新建会话窗口还没准备好，请稍后重试');
        launchCenter.open('session', options);
        const menu = document.getElementById('new-session-menu');
        if (!menu || menu.style.display === 'none') throw new Error('新建会话窗口没有打开，请稍后重试');
      },
    });
    hubWebRoundtableUi.subscribe(() => {
      hubWebSessionsUi?.refreshList?.();
      sessionSplit?.sync?.();
    });
    window.__webRoundtableHide = () => hubWebRoundtableUi.close();
  } catch (error) { console.warn('[web-roundtable] 网页圆桌未启动：', error.message); }
  // 启动中心「AI 网页」页 F3 终版（renderer/launch-f3-web.js，2026-12-10）。
  try { require('./launch-f3-web.js').installLaunchF3Web({ document, window, webUi: hubWebSessionsUi, launchCenter }); }
  catch (error) { console.warn('[launch-center] AI 网页 F3 未启用：', error && error.message); }
  window.__webSessionHide = () => hubWebSessionsUi.hidePanel();
  window.__webSessionAfterShow = () => refreshAppToolbar();
  window.__webSessionAfterLeave = () => { setShellNavActive('home'); refreshAppToolbar(); };
  // 左侧栏「更多」里的「网页」入口（参考 AI HUB-C coding-web.js）：支持固定到主侧栏，打开独立「AI 网页」工作区页。
  try {
    const webWorkspacePage = require('./web-workspace-page').createWebWorkspacePage({
      document,
      window,
      webUi: hubWebSessionsUi,
      roundtableUi: hubWebRoundtableUi,
      launchCenter,
      closeOtherPanels: () => {
        flushAllComposerDraftsNow();
        launchCenter.close();
        window.hubWorkspaces?.close();
        memoryPanel.close();
        capabilityPanel.close();
        accountCenterPanel.close();
        require('./fullpage-hide').hideOtherFullPages(window, '__webWorkspaceHide');
      },
      onShow: () => { setShellNavActive(null); refreshAppToolbar(); },
      onClose: () => { scheduleAppToolbarRefresh(); },
      showToast: message => showToast(message),
    });
    window.__webWorkspaceHide = () => webWorkspacePage?.close();
    window.__webWorkspaceShow = () => webWorkspacePage?.open();
    document.getElementById('btn-web-workspace')?.addEventListener('click', () => {
      sessionOpenIntent += 1;
      webWorkspacePage?.open();
    });
  } catch (error) { console.warn('[web-workspace] init failed:', error?.message); }
} catch (error) { console.warn('[web-sessions] AI 网页未启动：', error.message); }
document.getElementById('btn-team')?.remove();
// 分身 Beta（2026-11-19 起公开版也带）：只在公司电脑上有服务；问到了才把入口亮出来。
try {
  const avatarButton = document.getElementById('btn-avatar');
  // 分身页脚本（约 155 KB）第一次点开时才加载（包5#3）；加载出错给一句原因，再点一次「分身」即重试。
  let avatarPage = null;
  const createAvatarPage = () => require('./avatar-page').createAvatarPage({
    document, window, ipcRenderer, selectSession: id => selectSession(id, { forceScrollBottom: true }),
    closeOtherPanels: () => {
      flushAllComposerDraftsNow();
      window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close();
      for (const key of ['__teamHide', '__weclawHide', '__qingzhouHide', '__skillPlazaHide', '__cloudHide', '__assistantHide', '__companyAssistantHide', '__companyMeetingHide', '__companyRoomsHide', '__companyForumHide', '__companyAttendanceHide', '__companyPptHide', '__communityHide', '__companyW3Hide', '__profileHide', '__wirelessHide', '__writingHide', '__rulesHide', '__xresearchHide', '__studyHide', '__ranHide', '__webSessionHide', '__webRoundtableHide', '__webWorkspaceHide', '__welinkBlackboardHide', '__teammatesHide']) window[key]?.();
    },
    showMessage: message => showToast(message),
  });
  window.__avatarHide = () => avatarPage?.close();
  avatarButton?.addEventListener('click', () => {
    try { avatarPage ||= createAvatarPage(); } catch (error) {
      console.warn('[avatar-page] 加载失败：', error && error.message);
      showToast(`分身页没打开（${(error && error.message) || '未知原因'}），再点一次「分身」重试`, 'error');
      return;
    }
    avatarPage.open();
  });
  ipcRenderer.invoke('avatar:status').then(state => {
    if (!avatarButton) return;
    if (state?.missing) avatarButton.remove(); else { avatarButton.hidden = false; avatarButton.style.display = ''; }
  }).catch(() => avatarButton?.remove());
} catch (error) { console.warn('[avatar-page] 分身入口未启动：', error && error.message); }
// 团队 Beta（团队 tab v2，2026-12-06）：问队友的分身，对方电脑起会话作答、回复自动送回。只在公司版有服务；问到了才亮出入口。
let initialTeammatesReady = Promise.resolve(null);
try {
  const teammatesPage = require('./teammates-page').createTeammatesPage({
    document, window, ipcRenderer, selectSession: id => selectSession(id, { forceScrollBottom: true }),
    closeOtherPanels: () => {
      flushAllComposerDraftsNow();
      window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close();
      for (const key of ['__teamHide', '__avatarHide', '__weclawHide', '__qingzhouHide', '__skillPlazaHide', '__cloudHide', '__assistantHide', '__companyAssistantHide', '__companyMeetingHide', '__companyRoomsHide', '__companyForumHide', '__companyAttendanceHide', '__companyPptHide', '__communityHide', '__companyW3Hide', '__profileHide', '__wirelessHide', '__writingHide', '__rulesHide', '__xresearchHide', '__studyHide', '__ranHide', '__webSessionHide', '__webRoundtableHide', '__webWorkspaceHide', '__welinkBlackboardHide']) window[key]?.();
    },
    showMessage: message => showToast(message),
  });
  window.__teammatesHide = () => teammatesPage.close();
  window.__teammatesShow = mateId => teammatesPage.open(mateId ? { mateId } : undefined);
  initialTeammatesReady = teammatesPage.init();
} catch (error) { console.warn('[teammates] 团队页未启动：', error && error.message); }
// 员工助手 Beta（2026-11-26）：一键让员工助手用上 HUB-H 的公司模型。只在公司版有服务；问到了才把入口亮出来。
try {
  const weclawButton = document.getElementById('btn-weclaw');
  const weclawPage = require('./weclaw-page').createWeclawPage({
    document, window, ipcRenderer,
    closeOtherPanels: () => {
      flushAllComposerDraftsNow();
      window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close();
      for (const key of ['__teamHide', '__avatarHide', '__qingzhouHide', '__skillPlazaHide', '__cloudHide', '__assistantHide', '__companyAssistantHide', '__companyMeetingHide', '__companyRoomsHide', '__companyForumHide', '__companyAttendanceHide', '__companyPptHide', '__communityHide', '__companyW3Hide', '__profileHide', '__wirelessHide', '__writingHide', '__rulesHide', '__xresearchHide', '__studyHide', '__ranHide', '__webSessionHide', '__webRoundtableHide', '__webWorkspaceHide', '__welinkBlackboardHide', '__teammatesHide']) window[key]?.();
    },
    showMessage: message => showToast(message),
  });
  window.__weclawHide = () => weclawPage.close();
  weclawButton?.addEventListener('click', () => weclawPage.open());
  ipcRenderer.invoke('weclaw:status', { quick: true }).then(state => {
    if (!weclawButton) return;
    if (state?.missing) weclawButton.remove(); else { weclawButton.hidden = false; weclawButton.style.display = ''; }
  }).catch(() => weclawButton?.remove());
} catch (error) { console.warn('[weclaw] 员工助手页未启动：', error && error.message); }
document.getElementById('btn-qingzhou')?.remove();
// 技能广场（2026-11-27）：左栏「规则」组里的「广场」。员工助手、AgentCenter、本机各家 AI 的技能一处找、一处装。
try {
  const skillPlaza = require('./skill-plaza-page').createSkillPlazaPage({
    companyMarket: require('../core/distribution').target === 'company',
    document, window, ipcRenderer,
    closeOtherPanels: () => {
      flushAllComposerDraftsNow();
      window.hubWorkspaces?.close(); memoryPanel.close(); capabilityPanel.close(); accountCenterPanel.close();
      for (const key of ['__teamHide', '__avatarHide', '__weclawHide', '__qingzhouHide', '__cloudHide', '__assistantHide', '__companyAssistantHide', '__companyMeetingHide', '__companyRoomsHide', '__companyForumHide', '__companyAttendanceHide', '__companyW3Hide', '__companyPptHide', '__profileHide', '__communityHide', '__wirelessHide', '__writingHide', '__rulesHide', '__xresearchHide', '__studyHide', '__ranHide', '__webSessionHide', '__webRoundtableHide', '__webWorkspaceHide', '__welinkBlackboardHide', '__teammatesHide']) window[key]?.();
    },
    showMessage: message => showToast(message),
  });
  window.__skillPlazaHide = () => skillPlaza.close();
  window.__skillPlazaShow = () => skillPlaza.open();
  document.getElementById('btn-skill-plaza')?.addEventListener('click', () => skillPlaza.open());
  // 「管理」：主进程让界面打开现有的「资源 → 工具」（打开后广场自己收起）。
  ipcRenderer.on('skill-plaza:open-manage', () => window.hubWorkspaces?.open('resources', 'tools'));
} catch (error) { console.warn('[skill-plaza] 技能广场未启动：', error && error.message); }
const openConfigModal = configModal.open;
window.__hubOpenConfigModal = openConfigModal; // 截图与验收脚本用（tests/capture-i18n-cdp.js）
// 设置弹窗顶部的「搜设置和功能」（2026-11-20 体验 1）：与 Ctrl+K 同一份功能索引。
try { require('./feature-search.js').mountSettingsSearch({ document, window, showMessage: message => showToast(message) }); } catch (error) { console.warn('[settings-search] 设置搜索未启动：', error && error.message); }
// 右下角回执小卡上的齿轮：打开配置并停在「桌面回执」（2026-11-11）。
ipcRenderer.on('desktop-notification:open-settings', async () => {
  try { await openConfigModal(); } catch (_) {}
  const el = document.getElementById('cfg-notify-mode-section');
  if (el) { window.__hubSettingsTabs?.reveal(el); el.scrollIntoView({ block: 'center' }); document.getElementById('cfg-notify-mode')?.focus(); }
});
const setCodexProfileForm = configModal.setCodexProfileForm;
document.addEventListener('hub-config-saved', () => {
  void refreshHubProxyInfo({ force: true });
  if (homeWorkbench) homeWorkbench.render();
});

const { createCompletionNotificationToggle } = require('./completion-notification-toggle.js');
completionNotificationToggle = createCompletionNotificationToggle({
  document,
  ipcRenderer,
  getNotificationTarget: getActiveCompletionNotificationTarget,
  openNotificationSettings: configModal.openNotificationSetup,
});
completionNotificationToggle.init();
ipcRenderer.on('completion-notification-config-changed', () => {
  void refreshHubProxyInfo();
});

const themeController = createThemeController({
  document,
  localStorage,
  terminalCache,
  openConfigModal,
  onThemeApplied: theme => ipcRenderer.send('hub:ui-theme', theme),
  saveTheme: theme => ipcRenderer.sendSync('ui-theme:set', theme),
  reportEvent: (event, extra) => { try { ipcRenderer.send('hub:page-window-event', { event, ...extra }); } catch {} },
});

const suspendIdleItem = document.getElementById('options-suspend-idle');
if (suspendIdleItem) {
  suspendIdleItem.addEventListener('click', async (event) => {
    event.stopPropagation();
    const optionsMenu = document.getElementById('options-menu');
    if (optionsMenu) optionsMenu.style.display = 'none';
    // 先预演再确认。以前这里只弹一句「已请求休眠 N 个」，skipped 的原因被直接
    // 丢掉，所以没人看得出自己的会话到底会不会被休眠、卡在哪一关——
    // 「某某 CLI 好像没有自动休眠」的错觉就是这么产生的。
    suspendIdleItem.setAttribute('aria-busy', 'true');
    let preview = null;
    try {
      preview = await ipcRenderer.invoke('preview-auto-suspend');
    } catch { preview = null; }
    suspendIdleItem.removeAttribute('aria-busy');

    const hours = ms => `${(Number(ms) / 3600000).toFixed(1)} 小时`;
    const lines = [];
    if (preview && preview.ok) {
      lines.push(`后台自动巡检：每 ${Math.round(preview.checkIntervalMs / 60000)} 分钟一次，`
        + `闲置满 ${hours(preview.idleMs)} 休眠${preview.schedulerRunning ? '（运行中）' : '（未启动）'}`);
      lines.push('');

      const kinds = Object.entries(preview.byKind || {}).sort((a, b) => b[1].total - a[1].total);
      if (kinds.length > 0) {
        lines.push(`当前 ${preview.total} 个活跃会话，按 CLI 分：`);
        for (const [kind, stat] of kinds) {
          lines.push(`  ${kind} ${stat.total} 个 · ${stat.eligible} 个已够钟`);
        }
        lines.push('');
      }

      const eligible = (preview.items || []).filter(item => item.eligible);
      if (eligible.length > 0) {
        lines.push(`会被休眠的 ${eligible.length} 个：`);
        for (const item of eligible.slice(0, 8)) {
          lines.push(`  · ${String(item.kind || '?').replace(/-resume$/, '')} · `
            + `${(item.title || '未命名').slice(0, 20)}（已闲置 ${hours(item.idleMs)}）`);
        }
        if (eligible.length > 8) lines.push(`  … 另有 ${eligible.length - 8} 个`);
        lines.push('');
      }

      const blocked = (preview.items || []).filter(item => !item.eligible);
      if (blocked.length > 0) {
        lines.push(`不会被休眠的 ${blocked.length} 个，原因：`);
        const grouped = new Map();
        for (const item of blocked) {
          const key = item.message || item.reason || '未知';
          if (!grouped.has(key)) grouped.set(key, []);
          grouped.get(key).push(item);
        }
        for (const [message, group] of [...grouped.entries()].sort((a, b) => b[1].length - a[1].length)) {
          const soonest = group
            .filter(item => item.remainingMs > 0)
            .sort((a, b) => a.remainingMs - b.remainingMs)[0];
          lines.push(`  · ${message} × ${group.length}`
            + (soonest ? `（最近的还差 ${hours(soonest.remainingMs)}）` : ''));
        }
        lines.push('');
      }
    } else {
      lines.push('（预演不可用，直接执行）', '');
    }

    lines.push('现在立即执行一次手动巡检吗？');
    lines.push('手动这次会额外跳过全部群聊成员；会话卡片、未读标记和历史都会保留。');

    if (!await require('./ui-feedback').confirmHubAction(lines.join('\n'), { title: '巡检长期闲置会话？', acceptLabel: '开始巡检' })) return;

    suspendIdleItem.setAttribute('aria-busy', 'true');
    try {
      const result = await ipcRenderer.invoke('suspend-idle-sessions', { idleMs: 5 * 60 * 60 * 1000 });
      if (!result || !result.ok) {
        // 不弹模态（D41）：会话都没动，报错提示说清原因，可从菜单再点一次重试。
        showToast((result && result.message) || '批量休眠失败，会话都没动；可稍后从菜单再点一次「巡检长期闲置会话」。', 'error');
        return;
      }
      // 成功不再弹全屏模态（2026-12-04 提示盘点 D42）：跳过原因在确认框的预演里已列过；侧栏会话随后转入休眠，
      //   这里只给一条不打断的轻提示说明结果。
      showToast(result.count > 0
        ? `已请求休眠 ${result.count} 个长期闲置会话；内存会在对应 CLI 退出后释放。`
        : '没有符合条件的长期闲置会话。', 'info');
    } catch (error) {
      showToast(`批量休眠失败：${error && error.message ? error.message : String(error)}`, 'error');
    } finally {
      suspendIdleItem.removeAttribute('aria-busy');
    }
  });
}

if (typeof MeetingRoom !== 'undefined') {
  MeetingRoom.init(sessions, getOrCreateTerminal);
}

const _pendingDormantResumes = new Map();
const dormantResumeWatch = require('./dormant-resume-watch').createDormantResumeWatch({
  onTimeout(id) {
    const session = sessions.get(id);
    if (!session || session.status !== 'dormant') { dormantResumeWatch.finish(id); return; }
    session._resumePending = false;
    paintSidebarResumePending(id, false);
    scheduleSessionListRender();
    // 卡片上排队的话按没发出结算、原文放回输入框（整屏超时页会替换掉输入框，放进草稿）。
    wakeSurface.fail(id, new Error('唤醒超过 90 秒没有完成'));
    if (activeSessionId === id) showDormantResumePlaceholder(session, null, { timedOut: true });
  },
});

ipcRenderer.on('session-created', async (_e, { session }) => {
  dormantResumeWatch.finish(session.id);
  nativeSessionBootstrap.record(session, { created: true });
  // When resuming a dormant session, the hubId matches an existing dormant
  // entry. Merge live PTY info on top of the dormant metadata so title /
  // preview / unread / pinned aren't wiped.
  const existing = sessions.get(session.id);
  if (codexAccountUi.resumeCodexAccountRestart(existing, session)) {
    // This is the same visible session, not a request to open a new tab.
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintCodexAccount?.();
    }
    scheduleFloatingBarState();
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  const pendingResume = _pendingDormantResumes.get(session.id) || null;
  // 用户点开休眠会话后在唤醒期间又切走（别的会话、主页、团队页）：唤醒完成只刷新侧栏，不把人拽回来。
  // 只管「点侧栏唤醒」这一条路：搜索结果「继续会话」、右键重启等入口发起时本来就要打开它，不记 selectIntent，照旧切过去。
  // 序号变了只说明点过别处；只弹出面板（桌面整理等）时会话照常醒来，真的换了会话或被整页盖住才放弃（第 5 轮核对）。
  const resumeAbandoned = pendingResume?.selectIntent != null && ((pendingResume.selectIntent !== sessionOpenIntent && userLeftSession(session.id))
    || (typeof document !== 'undefined' && document.body.classList.contains('team-page-open'))
    || (typeof terminalPanelEl !== 'undefined' && !!terminalPanelEl?.classList?.contains('home-active')));
  const wasDormant = !!pendingResume || !!(existing && existing.status === 'dormant');
  if (pendingResume) _pendingDormantResumes.delete(session.id);
  // 下面各条分支（群聊成员、助理类会话、后台唤醒、用户已切走）都可能重建或不重建界面：统一先保住排队气泡与草稿，
  // 本轮同步合并完会话状态后放行排队的话（settle 可重复调用）。
  if (wasDormant) { preserveWakeComposer(session.id); setTimeout(() => wakeSurface.settle(session.id, 'ok'), 0); }
  paintSidebarResumePending(session.id, false);
  if (wasDormant) {
    // CodeAgent 唤醒：主进程给的显示名为空（或只是占位）时保留本地已有的，不等下一轮回答完才恢复（2026-10-18 用户反馈 v2.1.11）。
    const codeAgentModels = require('../core/codeagent-models');
    const keepModel = codeAgentModels.isCodeAgentSession(session) && existing && existing.currentModel
      && codeAgentModels.isPlaceholderModel(session.currentModel) && !codeAgentModels.isPlaceholderModel(existing.currentModel);
    sessions.set(session.id, {
      ...existing,
      ...session,
      ...(keepModel ? { currentModel: existing.currentModel } : {}),
      ...(!session.codeagentActualModel && existing?.codeagentActualModel ? { codeagentActualModel: existing.codeagentActualModel } : {}),
      status: 'idle',
      _resumePending: false,
      // preserve persisted UX state
      pinned: !!existing.pinned,
      bottomed: !!existing.bottomed && !existing.pinned,
      unreadCount: existing.unreadCount || 0,
      replyTier: existing.replyTier || null,
      replyTierAt: existing.replyTierAt || null,
      replyEverPinned: !!existing.replyEverPinned,
      suspendedAt: null,
      suspendReason: null,
      // Main reconciles provider-native ids/paths during resume.  Its fresh
      // binding must replace stale dormant metadata, not the other way around.
      ccSessionId: session.ccSessionId || existing.ccSessionId,
      transcriptPath: session.transcriptPath || existing.transcriptPath,
      lastOutputPreview: existing.lastOutputPreview,
    });
  } else {
    // 会话已经建好（活着）：「唤醒中」到此结束。按新权限重启的 DSH 卡片，休眠通知晚于新会话的通知到达（本地还不是休眠），
    // 不清掉的话侧栏一直挂「唤醒中 / 在跑」（Issue #1094 真机实测）。
    sessions.set(session.id, { ...existing, ...session, _resumePending: false,
      ...(existing ? { unreadCount: existing.unreadCount || 0, pinned: !!existing.pinned,
        bottomed: !!existing.bottomed && !existing.pinned, lastOutputPreview: existing.lastOutputPreview,
        replyTier: existing.replyTier || null, replyTierAt: existing.replyTierAt || null, replyEverPinned: !!existing.replyEverPinned } : {}) });
  }
  const createdRuntimeSession = sessions.get(session.id);
  // C30b：{...旧, ...新} 合并会粘留旧回落原因；以新会话对象为准（复审 P1-3）。
  if (require('../renderer/codeagent-fallback-notice').applyRunModeFields(createdRuntimeSession, session, require('../core/ai-kinds').isCodeAgentKind, { full: true }) && session.id === activeSessionId && typeof syncFallbackNotice === 'function') syncFallbackNotice();
  // 讨论群只读标记以主进程为准：主进程撤掉后（用户放开可写、成员重建）不带这个键，合并时别留着本地的旧值（复核 d6be230b3 P0-3）。
  if (createdRuntimeSession && require('../core/session-permission-switch').syncReadOnlyFlag(createdRuntimeSession, session)) scheduleFloatingBarState();
  if (createdRuntimeSession) {
    observeSessionRuntime(createdRuntimeSession, {
      state: RUNTIME_IDLE,
      source: wasDormant ? 'session-resumed' : 'session-created',
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Date.now(),
    });
  }
  dropLeftComposer(session.id);
  if (sessionSplit?.handlesCreated(session.id)) {
    scheduleSessionListRender();
    return;
  }
  // 原生投研 PTY 由扩展投研面板内嵌挂载；不抢占主终端，也不进入左栏。
  if (session.purpose === 'xresearch-research') {
    scheduleSessionListRender();
    window.dispatchEvent(new CustomEvent('xresearch-session-created', { detail: session }));
    return;
  }
  if (session.purpose === 'hub-assistant') {
    scheduleSessionListRender();
    return;
  }
  // 公司助理的简报和团队分析会在后台创建会话；成员页输入与团队导航保持原位。
  if (session.purpose === 'company-assistant' || session.purpose === 'company-ai') {
    if (wasDormant && activeSessionId === session.id && !resumeAbandoned && !document.body.classList.contains('team-page-open')) await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    scheduleSessionListRender();
    return;
  }
  if (session.purpose === 'wireless-proposal') {
    if (wasDormant && activeSessionId === session.id && !resumeAbandoned) await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    scheduleSessionListRender();
    return;
  }
  // 手机拍图在后台创建或唤醒；只在用户已经选中它时切入，保留其他会话的输入。
  if (session.purpose === 'hub-photo-assistant') {
    if (wasDormant && !resumeAbandoned && activeSessionId === session.id) {
      await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    }
    scheduleSessionListRender();
    return;
  }
  // Delegated work must not replace the conversation or the draft currently
  // being written in the assistant. Users open the target explicitly.
  if (assistantPanel.isOpen()) {
    scheduleSessionListRender();
    void assistantPanel.refresh();
    return;
  }
  // Meeting room no longer mounts embedded xterms. Keep only the lightweight
  // session metadata here; an xterm is created and hydrated on explicit shell
  // selection, otherwise dozens of invisible 10k-line buffers accumulate.
  if (session.meetingId) {
    // A member explicitly opened while dormant needs its standalone surface
    // mounted after resume. Background group wakes must never steal selection.
    if (wasDormant && !resumeAbandoned && activeSessionId === session.id) {
      await selectSession(session.id, { forceScrollBottom: pendingResume?.forceScrollBottom === true });
    }
    scheduleSessionListRender();
    return;
  }
  // Background creation/recovery only refreshes the sidebar. Explicit user resumes
  // still mount the terminal, while other sessions retain their unread state.
  if (resumeAbandoned || (!pendingResume && activeSessionId !== session.id && (session.openInBackground === true || !!existing))) {
    // 唤醒期间用户切走了：卡片上排队的话照样按序发出（状态行收起）。
    if (wasDormant) wakeSurface.settle(session.id, 'ok');
    scheduleSessionListRender();
    schedulePersist();
    return;
  }
  // 普通会话的唤醒流程会直接把终端展示给用户，此刻才算真正“已读”。群聊成员
  // 的后台/工作流唤醒会在上面的 meeting 分支返回，因此仍保留休眠前的未读标记。
  const activatedSession = sessions.get(session.id);
  if (activatedSession) clearSessionAttention(activatedSession, { clearUnread: true });
  // 正在用输入法组字：等这个词打完再换输入栏，否则拼音会断在半截。等的时候用户走开了就不再挂回来（点回来时照常画出）。
  if (composerHandover.isComposing(session.id)) {
    await composerHandover.composed(session.id);
    if (activeSessionId !== session.id || activeMeetingId || !composerHandover.isHeld(session.id)) { dropLeftComposer(session.id); scheduleSessionListRender(); schedulePersist(); return; }
  }
  void savePreviewState({ nonBlocking: true });
  clearPreviewUI();
  activeSessionId = session.id;
  activeMeetingId = null;
  completionNotificationToggle.refreshTarget();
  const mrp = document.getElementById('meeting-room-panel');
  if (mrp) mrp.style.display = 'none';
  // 2026-09-02：session-created 会直接亮出终端面板，但此前只隐藏了群聊面板。
  // 主区是 flex 容器，学习面板若还开着就会和终端并排各占一半。
  if (window.__studyHide) window.__studyHide();
  if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__avatarHide?.(); window.__weclawHide?.(); window.__qingzhouHide?.(); window.__skillPlazaHide?.(); window.__communityHide?.(); window.__welinkBlackboardHide?.(); window.__teammatesHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.(); window.__webWorkspaceHide?.(); window.__annualBadgesHide?.();
  if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
  window.__companyRoomsHide?.(); window.__profileHide?.();
  window.__rulesHide?.(); // 独立页面互斥
  window.__codeagentAccountsHide?.(); // Token 页同样让位：打开启动窗口时不收它，真进了会话 / 群聊才收
  if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
  if (terminalPanelEl) terminalPanelEl.style.display = '';
  ipcRenderer.send('focus-session', { sessionId: session.id });
  paintSidebarActiveTarget({ sessionId: session.id });
  sessionListRenderer.revealCreatedItem(session.id);
  // A league shortcut may have requested card/PTY before this asynchronous
  // event arrived. Honor that last explicit intent; otherwise a late create
  // event makes the card button intermittently bounce back to PTY.
  const requestedView = _xresearchRequestedSessionViews.get(session.id);
  if (requestedView) _xresearchRequestedSessionViews.delete(session.id);
  // New sessions and resumed sessions share the same card-first default.
  // Backstage remains an explicit action during the current viewing period.
  applyViewMode(
    requestedView || selectionViewModeForSession(session.id, session),
    { remember: false, skipPreviousCardCapture: true },
  );
  showTerminal(session.id, {
    forceScrollBottom: !!(pendingResume && pendingResume.forceScrollBottom),
    // 唤醒期间已在卡片上排队的气泡，换成活会话重载历史时原样保留。
    keepOptimistic: wasDormant,
  });
  if (wasDormant) wakeSurface.settle(session.id, 'ok');
  // 唤醒完成后与普通切会话一致：自动聚焦输入框（卡片视图下终端不可见，showTerminal 的 focus 不适用）。
  if (pendingResume) {
    const resumedId = session.id;
    setTimeout(() => {
      if (activeSessionId !== resumedId) return;
      if (sessionSplit && !sessionSplit.isPrimaryFocused()) return;
      const box = document.querySelector('.terminal-panel .floating-input-box');
      if (box && document.activeElement !== box) { box.focus(); placeCaretAtContenteditableEnd(box); }
    }, 50);
  }
  scheduleSessionListRender();
  await restorePreviewForContext(`session:${session.id}`);
});

// Spec 3 · W12：transcript-tap session-bound 触发的 IPC，内存 sessions Map 同步
// codex/gemini 的 resume meta（之前只落盘 lastPersistedSessions，renderer 内存
// 拿不到 → reboot 才生效）。Claude/claude-resume 不走这条（ccSessionId 走 hook-event）。
ipcRenderer.on('session-meta-updated', (_e, ev) => {
  if (!ev || !ev.hubSessionId) return;
  const s = sessions.get(ev.hubSessionId);
  if (!s) return;
  if (ev.ccSessionId) s.ccSessionId = ev.ccSessionId;
  if (ev.transcriptPath) s.transcriptPath = ev.transcriptPath;
  if (ev.codexSid) s.codexSid = ev.codexSid;
  if (ev.codexSessionsRoot) s.codexSessionsRoot = ev.codexSessionsRoot;
  if (ev.codexAllowMtimeFallback) s.codexAllowMtimeFallback = true;
  if (ev.geminiChatId) s.geminiChatId = ev.geminiChatId;
  if (ev.geminiProjectHash) s.geminiProjectHash = ev.geminiProjectHash;
  if (ev.geminiProjectRoot) s.geminiProjectRoot = ev.geminiProjectRoot;
  if (ev.kimiSid) s.kimiSid = ev.kimiSid;
  if (ev.kimiSessionDir) s.kimiSessionDir = ev.kimiSessionDir;
  // 归档会搬运整个 workspace：dormant 条目的 cwd 也要跟着走，否则唤醒时指向已不存在的目录。
  if (ev.cwd) s.cwd = ev.cwd;
  const collapsed = (ev.ccSessionId || ev.codexSid || ev.geminiChatId || ev.kimiSid)
    ? collapseDormantNativeDuplicates(sessions)
    : [];
  if (ev.ccSessionId || ev.transcriptPath || ev.codexSid || ev.codexSessionsRoot || ev.codexAllowMtimeFallback || ev.geminiChatId || ev.geminiProjectHash || ev.geminiProjectRoot || ev.kimiSid || ev.kimiSessionDir || ev.cwd) {
    schedulePersist();
  }
  if (collapsed.length) scheduleSessionListRender();
  if (ev.hubSessionId === activeSessionId && currentView === 'card' && typeof loadSessionHistoryToOverlay === 'function') {
    loadSessionHistoryToOverlay(ev.hubSessionId).catch(err => {
      console.warn('[session-meta-updated] card reload failed:', err);
    });
  }
});

// Spec 3 · W13：清理 _cardReloadState 的 session 条目，防 Map 长期累积。
// session-closed 触发，确保即使 inProgress 异常残留也不影响新生命周期同 sessionId 的 session。
// 交卷收工先登记、后退出。两者之间点开原成员时，仍按这次侧栏点击唤醒。
// suspendedAt 是主进程开始收工的时间，不能用收到退出通知的时间代替。
function pickedDuringTeamRelease(id, session) {
  return session?.suspendReason === 'team-delivered' && session.suspendedAt > 0
    && lastSidebarPick?.id === id && lastSidebarPick.intent === sessionOpenIntent
    && lastSidebarPick.at >= session.suspendedAt && !activeMeetingId && !userLeftSession(id);
}

ipcRenderer.on('session-suspended', (_e, { sessionId, session }) => {
  composerWaits.drop(sessionId);
  // 休眠、原地重启、换权限重启：旧进程的「收起后回卡片」登记作废，新一代起来的推送不被它切视图（C29 审查 P1-4）。
  handbackView.cancel(sessionId);
  if (codexAccountUi.preserveCodexAccountRestart(sessions.get(sessionId), session)) {
    // Account restart retains terminal/composer/card objects and their focus.
    _deferredSendQueue?.sessionChanged(sessionId);
    clearRuntimeTruthExpiryTimer(sessionId);
    clearTerminalActivitySession(sessionId);
    scheduleFloatingBarState();
    scheduleSessionListRender();
    return;
  }
  const booting = nativeSessionBootstrap.remove(sessionId);
  // An explicit suspension can also overtake the initial list. Keep its
  // historical entry while preventing that list from reviving a live writer.
  if (booting && session && !sessions.has(sessionId)) {
    sessions.set(sessionId, { ...session, id: sessionId, status: 'dormant' });
  }
  sessionSplit?.closed(sessionId);
  const local = sessions.get(sessionId);
  if (!local) return;
  if (window._cardLoadSeqBySid) window._cardLoadSeqBySid.delete(sessionId);
  clearCardLiveRefreshState(sessionId);
  if (window._codexHistoryRetryState && window._codexHistoryRetryState.has(sessionId)) {
    const state = window._codexHistoryRetryState.get(sessionId);
    if (state && state.timer) { try { clearTimeout(state.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  if (_turnCompleteBackfillTimers.has(sessionId)) {
    try { clearTimeout(_turnCompleteBackfillTimers.get(sessionId)); } catch {}
    _turnCompleteBackfillTimers.delete(sessionId);
  }
  if (typeof _w16RemoveTimers !== 'undefined' && _w16RemoveTimers.has(sessionId)) {
    try { clearTimeout(_w16RemoveTimers.get(sessionId)); } catch {}
    _w16RemoveTimers.delete(sessionId);
  }
  if (typeof _groupChatWorkingExpiryTimers !== 'undefined' && _groupChatWorkingExpiryTimers.has(sessionId)) {
    try { clearTimeout(_groupChatWorkingExpiryTimers.get(sessionId)); } catch {}
    _groupChatWorkingExpiryTimers.delete(sessionId);
  }
  if (_cardHistoryHydratedSid === sessionId) _cardHistoryHydratedSid = null;

  const pinned = !!local.pinned;
  const bottomed = !!local.bottomed && !pinned;
  const unreadCount = local.unreadCount;
  const replyTier = local.replyTier || null;
  const replyTierAt = local.replyTierAt || null;
  const replyEverPinned = !!local.replyEverPinned;
  Object.assign(local, session || {}, {
    id: sessionId,
    status: 'dormant',
    pinned,
    bottomed,
    unreadCount,
    replyTier,
    replyTierAt,
    replyEverPinned,
    _agentWorking: false,
    gcWorking: false,
  });
  observeSessionRuntime(local, {
    state: RUNTIME_DORMANT,
    source: 'session-suspended',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: Date.now(),
  }, { mirrorLegacy: false });
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  // 卡片改回终端：输入框马上要拆掉重建，开着的技能列表先记下，新输入框挂好后原样打开。
  const heldComposer = session?.suspendReason === 'serve-fallback' && holdComposerForFallback(sessionId);
  if (!heldComposer) {
    if (session?.suspendReason === 'serve-fallback') rememberComposerPickers(sessionId);
    disposeCachedTerminal(sessionId);
    composerDraftDebouncer.cancel(sessionId);
    nativeDraftControllers.delete(sessionId);
    pruneQuestionDrafts(sessionId);
  }
  // CodeAgent-Lite 改回终端（suspendReason=serve-fallback）：用户正看着它时同样原地保持，新终端建好后由 session-created 挂回；
  // 已切去别处的不动画面（新会话后台接上）。
  const serveFallbackKeepOpen = session?.suspendReason === 'serve-fallback' && !activeMeetingId;
  // 休眠（含自动休眠、一键归档）后该会话的「打开后台」类提示已无从处理，一并收掉；原地重启、改回终端保持画面的除外。
  if (!_restartKeepOpen.has(sessionId) && !serveFallbackKeepOpen) require('./sticky-notice').removeSessionNotices(document, sessionId);
  if (activeSessionId === sessionId && (_restartKeepOpen.has(sessionId) || serveFallbackKeepOpen)) {
    // 用户正看着它点了重启：保持选中，主区显示「正在唤醒」，恢复后 session-created 按当前选中照常挂回（restartSessionInPlace）。
    local._resumePending = true;
    paintSidebarResumePending(sessionId, true);
    ipcRenderer.send('focus-session', { sessionId: null });
    if (heldComposer) wakeSurface.begin(sessionId, 'fallback');
    else {
      cardMultiSelectController.setVisible(false);
      showDormantResumePlaceholder(local, null, { switching: serveFallbackKeepOpen && !_restartKeepOpen.has(sessionId) });
    }
  } else if (activeSessionId === sessionId && pickedDuringTeamRelease(sessionId, session)) {
    // 复用正常恢复路径，仍检查占用和账号。切走或手动收起时不自动拉回。
    void selectSession(sessionId, { forceScrollBottom: lastSidebarPick.forceScrollBottom }).catch(error => {
      if (!userLeftSession(sessionId) && local.status === 'dormant') showDormantResumePlaceholder(local, error);
    });
  } else if (activeSessionId === sessionId) {
    activeSessionId = null;
    // 和关掉 / 删掉会话同一套回主页（原来手写半套，卡片视图下关会话会留下卡片层和问题目录）。
    returnHomeAfterActiveClosed();
  }
  renderSessionList();
  schedulePersist();
  _deferredSendQueue?.sessionChanged(sessionId);
  window.dispatchEvent(new CustomEvent('hub-session-suspended', { detail: { sessionId, session: local } }));
});

// CLI 进程自己死了（不是用户删 / 重启 / 工作区迁移）。
//
// 2026-09-07 评审实测：结束 PTY 后会话和输入框一起消失，界面凭空回到空状态，
// 用户既看不到“它断了”，也没有任何重连入口。这里不删记录，而是把它落成
// “可唤醒”：
//   - 为什么是 dormant 而不是 error：重启那条接口要求主进程那边还留着会话记录，
//     而 PTY 退出时它已经被删了——只有休眠唤醒那条路只依赖渲染层自己保存的元数据，
//     能真的把会话拉回来。标成 error 会得到一个按了没反应的“重连”按钮。
//   - _processLost 单独记一笔“进程是怎么没的”，好让输入框说“CLI 进程退出码 1”
//     而不是笼统的“会话已休眠”。
// 不可恢复的 CLI（如宙主 shell）没有可唤醒的东西，仍走原来的删除路径。
function describePtyExit(exitInfo) {
  const signal = exitInfo && exitInfo.signal ? String(exitInfo.signal).trim() : '';
  if (signal) return `CLI 进程被信号 ${signal} 结束`;
  const code = Number(exitInfo && exitInfo.exitCode);
  if (Number.isFinite(code)) return `CLI 进程退出码 ${code}`;
  return 'CLI 进程已退出';
}

function markSessionProcessLost(sessionId, exitInfo) {
  const session = sessions.get(sessionId);
  if (!session) return false;
  const reason = describePtyExit(exitInfo);
  const now = Date.now();
  session.status = 'dormant';
  _deferredSendQueue?.sessionChanged(sessionId);
  session._processLost = { reason, at: now };
  // 进程没了：该会话的「打开后台」类提示无从处理，收掉（崩溃原因另有提示）。
  require('./sticky-notice').removeSessionNotices(document, sessionId);
  session.lastError = reason;
  session._agentWorking = null;
  session._runSource = null;
  session.runStartedAt = null;
  session.cardWorkingSince = null;
  session.gcWorking = false;
  session._resumePending = false;
  clearSessionAttention(session);
  observeSessionRuntime(session, {
    state: RUNTIME_DORMANT,
    source: 'pty-exit-unrequested',
    confidence: CONFIDENCE_AUTHORITATIVE,
    observedAt: now,
    evidence: reason,
  }, { mirrorLegacy: false });
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  // 草稿存着（重连后还在输入框里），终端缓存也存着（最后一屏就是现场）。
  if (activeSessionId === sessionId && typeof updateFloatingBarState === 'function') {
    updateFloatingBarState();
  }
  scheduleSessionListRender();
  schedulePersist();
  return true;
}

// 会话关掉 / 被删后，渲染端的视图与缓存收尾（session-closed 与删群移除休眠成员共用）。
function releaseClosedSessionView(sessionId) {
  nativeSessionBootstrap.remove(sessionId);
  sessionSplit?.closed(sessionId);
  cardHistoryViews.drop(sessionId);
  floatingPromptDeliveries.delete(sessionId);
  composerWaits.drop(sessionId);
  if (_channelWarmupGate) _channelWarmupGate.drop(sessionId);
  // 关闭 / 删除的会话撤掉「收起后回卡片」登记：同编号从回收站恢复时不被旧登记切视图（C29 审查 P1-4）。
  handbackView.cancel(sessionId);
}

// 从「最近删除」恢复的会话（主进程 meeting-trash:restore 推来，Issue #89 / #3435）：按启动时同一套规则变回休眠会话，侧栏立刻出现。
function hydrateRestoredSessionMeta(meta) {
  const sid = meta?.hubId || meta?.id;
  if (!sid) return null;
  const row = { ...meta, hubId: sid };
  try {
    dormantRows.assertSessionRow(row);
    return dormantSessionFromMeta(row).session;
  } catch {
    return dormantSessionFromMeta(dormantRows.repairSessionRow(row, sessionModelId)).session;
  }
}
ipcRenderer.on('session-restored', (_e, { session: meta } = {}) => {
  const sid = meta?.hubId || meta?.id;
  if (!sid) return;
  const existing = sessions.get(sid);
  if (existing && existing.status !== 'dormant') return;
  const hydrated = hydrateRestoredSessionMeta(meta);
  if (!hydrated) return;
  sessions.set(sid, hydrated);
  renderSessionList();
  schedulePersist();
  try { window.dispatchEvent(new CustomEvent('hub:session-restored', { detail: { sessionId: sid } })); } catch {}
});
// 从「最近删除」恢复的群聊（#3435）：成员会话与群聊一起放回内存，左侧立刻刷新展示，无需重启软件。
ipcRenderer.on('meeting-restored', (_e, { meeting: rawMeeting, sessions: memberList } = {}) => {
  const mid = rawMeeting?.id;
  if (!mid) return;
  for (const meta of Array.isArray(memberList) ? memberList : []) {
    const sid = meta?.hubId || meta?.id;
    if (!sid) continue;
    const existing = sessions.get(sid);
    if (existing && existing.status !== 'dormant') continue;
    const hydrated = hydrateRestoredSessionMeta({ ...meta, hubId: sid, meetingId: meta.meetingId || mid });
    if (hydrated) sessions.set(sid, hydrated);
  }
  if (!meetings[mid]) {
    let hydratedMeeting = null;
    try { hydratedMeeting = dormantRows.meetingFromRow({ ...rawMeeting, status: 'dormant' }).session; }
    catch { hydratedMeeting = dormantRows.repairMeetingRow({ ...rawMeeting, status: 'dormant' }).session; }
    if (hydratedMeeting) meetings[mid] = hydratedMeeting;
  }
  maybePreloadMeetingRoom();
  renderSessionList();
  schedulePersist();
  try { window.dispatchEvent(new CustomEvent('hub:meeting-restored', { detail: { meetingId: mid } })); } catch {}
});

// 群里移除成员后的界面收尾（与侧栏右键删除成员一致）：休眠成员没有 session-closed，要自己从列表去掉再保存。
window.forgetRemovedMember = sid => {
  require('./card-edit-resend').clearStoppedTurns(window.localStorage, sid);
  sessions.delete(sid);
  require('./sticky-notice').removeSessionNotices(document, sid);
  if (activeSessionId === sid) activeSessionId = null;
  renderSessionList();
  schedulePersist();
};

ipcRenderer.on('session-closed', (_e, { sessionId, exitInfo, requested }) => {
  releaseClosedSessionView(sessionId);
  const closing = sessions.get(sessionId);
  // 只管普通会话：群聊成员会话的生命周期由会议室自己管，把它们一并留下
  // 会改变群聊的行为，而那是本卡完全无关的地盘。
  if (!requested && closing && !closing.meetingId
      && require('../core/session-capabilities').keepsRecordOnExit(closing)) {
    markSessionProcessLost(sessionId, exitInfo);
    return;
  }
  const wasXresearchResearch = !!(closing && closing.purpose === 'xresearch-research');
  finishClosedSession(sessionId);
  renderSessionList();
  if (wasXresearchResearch) {
    window.dispatchEvent(new CustomEvent('xresearch-session-closed', { detail: { sessionId } }));
  }
});

function finishClosedSession(sessionId) {
  // 收起「正在唤醒…已用 N 秒」读秒（含 checking / connecting 阶段的 250ms 定时器）。
  wakeSurface.clear(sessionId);
  // 关掉 / 删掉的会话：自动续跑倒计时一并撤（W5 审查 r1 P1-3；主进程那头由 close-session / delete-session 撤卡）。
  try { window.__hubAutoResume?.dropSession(sessionId); } catch { /* 只影响自动续跑 */ }
  dropPreviewContext(`session:${sessionId}`);
  if (window._cardLoadSeqBySid) window._cardLoadSeqBySid.delete(sessionId);
  clearCardLiveRefreshState(sessionId);
  if (window._codexHistoryRetryState && window._codexHistoryRetryState.has(sessionId)) {
    const st = window._codexHistoryRetryState.get(sessionId);
    if (st && st.timer) { try { clearTimeout(st.timer); } catch {} }
    window._codexHistoryRetryState.delete(sessionId);
  }
  if (_codexSubmitPendingTimers.has(sessionId)) {
    clearTimeout(_codexSubmitPendingTimers.get(sessionId));
    _codexSubmitPendingTimers.delete(sessionId);
  }
  clearFloatingInputDraft(sessionId);
  nativeDraftControllers.delete(sessionId);
  pruneQuestionDrafts(sessionId);
  if (_cardHistoryHydratedSid === sessionId) _cardHistoryHydratedSid = null;
  if (_turnCompleteBackfillTimers.has(sessionId)) {
    try { clearTimeout(_turnCompleteBackfillTimers.get(sessionId)); } catch {}
    _turnCompleteBackfillTimers.delete(sessionId);
  }
  // 多方审查 P1 (Claude 共识)：W16 _w16RemoveTimers 也要在 session-closed 时清理，
  // 否则 1.5s 后 timer 触发时 sessions.get(sessionId) === undefined → 走 .remove() 分支，
  // 加上未做 dataset 过滤前会误删别 session 的 indicator。即使加了 dataset 过滤，timer
  // 残留也是 leak。一起清。
  if (typeof _w16RemoveTimers !== 'undefined' && _w16RemoveTimers.has(sessionId)) {
    try { clearTimeout(_w16RemoveTimers.get(sessionId)); } catch {}
    _w16RemoveTimers.delete(sessionId);
  }
  sessions.delete(sessionId);
  _deferredSendQueue?.sessionChanged(sessionId);
  // 会话关掉后它的 ⓘ 说明一并清掉，不留给同 id 的新会话。
  require('./session-info-notes').clearSessionInfoNotes(sessionId);
  require('./sticky-notice').removeSessionNotices(document, sessionId);
  inputDroppedNotes.clear(sessionId);
  forgetViewModeForSession(sessionId);
  clearRuntimeTruthExpiryTimer(sessionId);
  clearTerminalActivitySession(sessionId);
  disposeCachedTerminal(sessionId);
  if (activeSessionId === sessionId) {
    activeSessionId = null;
    returnHomeAfterActiveClosed();
  }
}

// 正看着的会话 / 群聊被关掉或删掉后回主页：复用 Esc 回主页的同一套主区收尾（shellController.restoreLauncherShell：
//   清卡片层与卡片浮层、切回终端视图、重挂主页占位、恢复主区显示），不另写半套。
//   上面盖着别的整页（团队、分身等）时只收主区、不抢导航，也不把被隐藏的主区亮出来。
function returnHomeAfterActiveClosed() {
  if (fileManagerPanel) fileManagerPanel.close();
  cardMultiSelectController.setVisible(false);
  const coveringPage = currentAppToolbarView();
  const covered = !!coveringPage && coveringPage !== '主页';
  const priorDisplay = terminalPanelEl.style.display;
  shellController.restoreLauncherShell();
  if (covered) terminalPanelEl.style.display = priorDisplay;
  if (completionNotificationToggle) completionNotificationToggle.refreshTarget();
  if (!covered) {
    setShellNavActive('home');
    if (homeWorkbench) homeWorkbench.render({ force: true });
  }
  refreshAppToolbar();
}

// session-updated 每个运行中的会话每秒可能来好几条（原生快照、用量记账都走这条）。
// 只有侧栏看得见的字段变了才重绘，只有要落盘的字段变了才保存；上下文这类遥测走 30 秒慢保存。
// 判断与排期都在 sessionUpdateGate（renderer/surface-change-gate.js）；下面处理体里的 return 都会经过 finally。
ipcRenderer.on('channel-session-swapped', (_e, { session } = {}) => {
  const local = session && sessions.get(session.id);
  if (!local) return;
  require('./channel-session-merge').mergeChannelMeta(local, session, { force: true });
  syncChannelTerminalStdin(local.id); syncBackstageButton();
  // 换句柄后整页重载会话记录（真实终端里聊的几轮只在 CLI 的会话记录 jsonl 里）；同一次换代只重载一次，见 scheduleChannelSwapReload。
  void scheduleChannelSwapReload(local.id);
  void channelUi.refreshState(local.id);
  scheduleFloatingBarState();
});

ipcRenderer.on('session-updated', (_e, { session }) => {
  const localBefore = session && sessions.get(session.id);
  const qdirKeyBefore = localBefore
    ? `${localBefore.transcriptPath || ''}|${localBefore.ccSessionId || ''}|${localBefore.codexSid || ''}|${localBefore.acpSid || ''}|${localBefore.kimiSid || ''}`
    : null;
  const updateGate = sessionUpdateGate.begin(localBefore);
  try {
  session = require('../core/title-metadata').preserveTitleMetadata(session, sessions.get(session.id));
  queueMicrotask(() => turnCardRenderer.refreshCardActions());
  nativeSessionBootstrap.record(session);
  if (!sessions.has(session.id)) return;
  const local = sessions.get(session.id);
  if (local.companyRoute === 'proxy' && local.contextSource === 'statusline') {
    session = require('../core/claude-context-fallback').preserveLiveContext(local, session);
  }
  // 讨论群只读标记双向跟主进程（整份会话资料才算数，局部更新不动；复核 d6be230b3 P0-3）。
  if (session.taskMode && session.taskMode !== local.taskMode && require('../core/task-mode').modeFor(session)) {
    local.taskMode = session.taskMode;
    scheduleFloatingBarState();
    schedulePersist();
  }
  if (require('../core/session-permission-switch').syncReadOnlyFlag(local, session)) scheduleFloatingBarState();
  // 结构化会话的卡片实况：运行态里影响实况的部分（阶段、批准请求、当前轮）变了就重画那张卡（其他会话不算）。
  const liveSigBefore = local.channelPrimary === 'structured' ? require('./turn-live-status').runtimeLiveSignature(local.nativeRuntime) : null;
  // 的更新会被旧门槛挡住，卡片不再实时刷新）。见 renderer/channel-session-merge.js；非结构化会话不动。
  if ((local.channelPrimary === 'structured' || session.channelPrimary === 'structured')
      && require('./channel-session-merge').mergeChannelMeta(local, session).swapped) {
    syncChannelTerminalStdin(local.id); syncBackstageButton();
    // 同 channel-session-swapped：整页重载会话记录，补回真实终端里聊的几轮（两条通知合并成一次）。
    void scheduleChannelSwapReload(local.id);
    void channelUi.refreshState(local.id);
  }
  if (session.runtimeBackend === 'claude-stream-json') {
    const old = local.nativeRuntime;
    const next = session.nativeRuntime;
    if (old && next && (next.epoch < old.epoch || (next.epoch === old.epoch && next.revision < old.revision))) return;
    // Read acknowledgement belongs to this window. Main runtime/usage snapshots
    // still carry their initial unreadCount and must not erase a received reply.
    const unreadCount = local.unreadCount;
    const replyTier = local.replyTier || null;
    const replyTierAt = local.replyTierAt || null;
    const replyEverPinned = !!local.replyEverPinned;
    Object.assign(local, session, { unreadCount, replyTier, replyTierAt, replyEverPinned });
    if (old?.cancellation?.status !== next?.cancellation?.status) window.MeetingRoom?.refreshNativeCancellation?.(local.id);
    // 用户点停止时撤回的排队原文放回输入框（只在出现新一次停止的撤回时才进去）。
    if (next?.returnedToInput?.at && next.returnedToInput.at !== old?.returnedToInput?.at) restoreStopReturnedText(local.id, old, next);
    if (session.nativeMigrationDraft && local._importedNativeDraft !== session.nativeMigrationDraft) {
      local._importedNativeDraft = session.nativeMigrationDraft;
      const input = [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === local.id)?.querySelector('.floating-input-box');
      if (!floatingInputDrafts.has(local.id) && (!input || !readContenteditablePlainText(input))) {
        floatingInputDrafts.set(local.id, session.nativeMigrationDraft);
        if (input) { input.textContent = session.nativeMigrationDraft; saveFloatingInputDraft(local.id, input); }
        else {
          try { localStorage.setItem('hub.claude-native.draft.v1:' + local.id, session.nativeMigrationDraft); }
          catch (error) { showToast('迁移草稿保存失败：' + error.message, 'error'); }
        }
      }
    }
    local.needsUserInput = next?.state === 'waiting';
    local.gcWorking = false;
    if (liveSigBefore !== null) refreshStructuredLiveCard(local, liveSigBefore);
    _updateStreamingIndicator(local.id);
    scheduleFloatingBarState();
    window.dispatchEvent(new CustomEvent('xresearch-session-updated', { detail: local }));
    return;
  }
  if (isNativeSession(local) && session.nativeRuntime) {
    const cancellationStatus = local.nativeRuntime?.cancellation?.status;
    if (!acceptNativeSnapshot(local, session)) return;
    pruneQuestionDrafts(local.id,local.nativeRuntime);
    if (cancellationStatus !== local.nativeRuntime?.cancellation?.status) {
      window.MeetingRoom?.refreshNativeCancellation?.(local.id);
    }
    if (session.nativeMigrationDraft && local._importedNativeDraft!==session.nativeMigrationDraft) {
      local._importedNativeDraft=session.nativeMigrationDraft;
      const input=[...document.querySelectorAll('.floating-input-bar')].find(bar=>bar.dataset.sessionId===local.id)?.querySelector('.floating-input-box');
      if(!floatingInputDrafts.has(local.id) && (!input || !readContenteditablePlainText(input))) {
        floatingInputDrafts.set(local.id,session.nativeMigrationDraft);
        if(input){input.textContent=session.nativeMigrationDraft;saveFloatingInputDraft(local.id,input);}
        else {try{localStorage.setItem('codex-native-draft:'+local.id,session.nativeMigrationDraft);}catch(error){console.warn('[codex-draft] migration save failed:',error.message);}}
      }
    }
    clearRuntimeTruthExpiryTimer(local.id);
    clearPtyRunningAnimationCandidate(local);
    if (liveSigBefore !== null) refreshStructuredLiveCard(local, liveSigBefore);
    _updateStreamingIndicator(local.id);
    scheduleFloatingBarState();
  }
  if (local.purpose === 'xresearch-research' || session.purpose === 'xresearch-research') {
    Object.assign(local, session);
    window.dispatchEvent(new CustomEvent('xresearch-session-updated', { detail: local }));
    return;
  }
  // Merge server updates but keep local preview/status (managed by renderer)
  if (session.meetingId) local.meetingId = session.meetingId;
  if (session.title && (!local.userRenamed || Number(session.titleRevision) > (Number(local.titleRevision) || 0))) {
    Object.assign(local, require('../core/title-metadata').titleMetadata(session));
  }
  if (session.ccSessionId) local.ccSessionId = session.ccSessionId;
  if (session.transcriptPath) local.transcriptPath = session.transcriptPath;
  if (session.codexSid) local.codexSid = session.codexSid;
  if (session.acpSid) local.acpSid = session.acpSid;
  if (session.acpProfileId) local.acpProfileId = session.acpProfileId;
  if (session.acpCapabilities) local.acpCapabilities = session.acpCapabilities;
  if (session.acpConfigOptions) local.acpConfigOptions = session.acpConfigOptions;
  if (Object.hasOwn(session,'cliRuntime')) local.cliRuntime = session.cliRuntime;
  // 终端型 ACP 会话（千问 / GLM CLI）的卡片提示也以主进程为准，重启后不留旧进程的退出提示。
  if (Object.hasOwn(session,'nativeActionError')) {
    local.nativeActionError = session.nativeActionError;
    local.nativeActionErrorKind = session.nativeActionErrorKind || null;
  }
  if (Object.hasOwn(session,'claudeSwitchStatus')) local.claudeSwitchStatus = session.claudeSwitchStatus;
  if (session.codexSessionsRoot) local.codexSessionsRoot = session.codexSessionsRoot;
  if (session.codexAllowMtimeFallback) local.codexAllowMtimeFallback = true;
  const codexAccountChanged = codexAccountUi.applyCodexAccountMeta(local, session);
  let antigravityAccountChanged = false;
  for (const key of ['antigravityProfile', 'antigravityProfileLabel']) {
    if (Object.hasOwn(session, key) && local[key] !== session[key]) {
      local[key] = session[key]; antigravityAccountChanged = true;
    }
  }
  if (antigravityAccountChanged) schedulePersist();
  if (['manual-failed', 'attention'].includes(session.codexSwitchStatus?.status)) {
    local._codexAccountRestart = false;
    if (session.status === 'dormant') {
      local.status = 'dormant';
      _deferredSendQueue?.sessionChanged(session.id);
    }
  }
  if (codexAccountChanged) schedulePersist();
  const claudeAccountMeta = claudeSessionAccountMeta(session);
  const claudeAccountChanged = Object.entries(claudeAccountMeta).some(([key, value]) => local[key] !== value);
  Object.assign(local, claudeAccountMeta);
  if (claudeAccountChanged) schedulePersist();

  if (session.mcpProfile) local.mcpProfile = session.mcpProfile;
  if (session.visitorAccess) local.visitorAccess = session.visitorAccess;
  if (Object.hasOwn(session, 'welinkLinked')) local.welinkLinked = session.welinkLinked === true;
  if (session.permissionMode) local.permissionMode = session.permissionMode;
  if (typeof session.fastMode === 'boolean') local.fastMode = session.fastMode;
  if (session.codexSpeedTier) local.codexSpeedTier = session.codexSpeedTier;
  if (session.kimiSid) local.kimiSid = session.kimiSid;
  if (session.kimiSessionDir) local.kimiSessionDir = session.kimiSessionDir;
  const effortChanged = !!session.effort && local.effort !== session.effort;
  if (effortChanged) local.effort = session.effort;
  if (session.sessionUsage) local.sessionUsage = session.sessionUsage;
  if (session.backgroundJobs) local.backgroundJobs = session.backgroundJobs;
  // CodeAgent：回答里的真实模型与当初请求的模型（core/codeagent-models.js）。
  if (session.codeagentActualModel) local.codeagentActualModel = session.codeagentActualModel;
  if (session.codeagentRequestedModel) local.codeagentRequestedModel = session.codeagentRequestedModel;
  if (session.codeagentLaunchModel) local.codeagentLaunchModel = session.codeagentLaunchModel;
  // C30b：运行中卡片改回终端（replaceServeWithPty 的 updateSessionMeta）、回落失败改回卡片时，运行方式与回落原因随这条更新过来：
  // 以主进程为准（不带原因就删掉旧的），正看着这个会话就当场同步提示条（上面的 _updateStreamingIndicator 跑在补拷之前，复审 P1-2）。
  // 这三处都就地 require（路径按 ../renderer 写，在 tests 目录下也能解析）、用 typeof 判 syncFallbackNotice：有单测把这些处理函数单独抽进 vm 跑，
  // 拿不到 renderer 顶层的函数。syncFallbackNotice 是顶层函数声明，在真实渲染进程里必在；接线由 C30b 单测按源码核对。
  if (require('../renderer/codeagent-fallback-notice').applyRunModeFields(local, session, require('../core/ai-kinds').isCodeAgentKind) && session.id === activeSessionId && typeof syncFallbackNotice === 'function') syncFallbackNotice();
  Object.assign(local, require('../core/session-model-pin').modelPinFields(session));
  if (typeof session.codeagentModelPick === 'boolean') local.codeagentModelPick = session.codeagentModelPick;
  if (session.codeagentForkSourceSessionId) local.codeagentForkSourceSessionId = session.codeagentForkSourceSessionId;
  if (session.codeagentPrefixFork) local.codeagentPrefixFork = session.codeagentPrefixFork;
  if (session.codeagentPoolAccount) { local.codeagentPoolAccount = session.codeagentPoolAccount; local.codeagentPoolLabel = session.codeagentPoolLabel || ''; }
  if (session.companyRoute) local.companyRoute = session.companyRoute;
  if (session.companyUpstream) local.companyUpstream = session.companyUpstream;
  if (session.companyGatewayId) local.companyGatewayId = session.companyGatewayId;
  Object.assign(local, require('../core/cli-api-profiles').metadata(session));
  if (session.companyProxyAccount) { local.companyProxyAccount = session.companyProxyAccount; local.companyProxyLabel = session.companyProxyLabel || ''; }
  let persistModel = effortChanged;
  if (session.currentModel && session.currentModel.id) {
    const previousModelId = local.currentModel && local.currentModel.id;
    local.currentModel = { ...session.currentModel };
    persistModel = persistModel || previousModelId !== local.currentModel.id;
  }
  if (session.userRenamed) local.userRenamed = true;
  if (session.autoTitleGenerated) local.autoTitleGenerated = true;
  if (session.branchSourceSessionId !== undefined) local.branchSourceSessionId = session.branchSourceSessionId;
  if (Number.isInteger(Number(session.branchIndex)) && Number(session.branchIndex) > 0) {
    local.branchIndex = Number(session.branchIndex);
  }
  if (typeof session.branchAutoTitlePending === 'boolean') {
    local.branchAutoTitlePending = session.branchAutoTitlePending;
  }
  if (typeof session.workspaceLabel === 'string') local.workspaceLabel = session.workspaceLabel;
  if (typeof session.contextPct === 'number') local.contextPct = session.contextPct;
  if (typeof session.contextUsed === 'number') local.contextUsed = session.contextUsed;
  if (typeof session.contextMax === 'number') local.contextMax = session.contextMax;
  if (session.contextWindowOverride) local.contextWindowOverride = session.contextWindowOverride;
  let persistRuntimeContext = false;
  if (typeof session.contextEffectiveMax === 'number'
      && local.contextEffectiveMax !== session.contextEffectiveMax) {
    local.contextEffectiveMax = session.contextEffectiveMax;
    persistRuntimeContext = true;
  }
  if (typeof session.contextEffectiveObservedAt === 'number'
      && local.contextEffectiveObservedAt !== session.contextEffectiveObservedAt) {
    local.contextEffectiveObservedAt = session.contextEffectiveObservedAt;
    persistRuntimeContext = true;
  }
  if (typeof session.lastCompletedAt === 'number'
      && session.lastCompletedAt >= (Number(local.lastCompletedAt) || 0)) {
    local.lastCompletedAt = session.lastCompletedAt;
  }
  if (typeof session.completionNotificationEnabled === 'boolean') {
    local.completionNotificationEnabled = session.completionNotificationEnabled;
  }
  if (session.id === activeSessionId) {
    // Auto-title and external rename updates already refresh the sidebar, but
    // the active terminal header used to keep the placeholder (for example
    // "Codex 1") until the user switched away and back. Keep both views on the
    // same authoritative session title without disturbing an in-progress
    // inline rename (the span is absent while its input is mounted).
    const activeTitle = toolbarCrumbEl && toolbarCrumbEl.querySelector('.terminal-title');
    if (activeTitle && activeTitle.textContent !== local.title) activeTitle.textContent = local.title;
    // 工作区标签也是 main 会在首轮之后改写的字段（临时区的名字换成正式项目名）。
    // T2 之前它长在 metrics 的目录 chip 上，靠下面那行 updateActiveMetricsRow 顺带
    // 刷新；搬进面包屑之后就得自己刷，否则用户会一直看着首轮之前那个旧名字。
    updateActiveCrumbWorkspace();
    updateActiveMetricsRow();
    if (persistModel) updateActiveModelChip();
    completionNotificationToggle.refreshTarget();
  }
  if (persistRuntimeContext || persistModel) schedulePersist();
  if (claudeAccountChanged || Object.hasOwn(session, 'claudeSwitchStatus')) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintClaudeAccount?.();
    }
    scheduleFloatingBarState();
  }
  if (codexAccountChanged) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintCodexAccount?.();
    }
    scheduleFloatingBarState();
  }
  if (antigravityAccountChanged) {
    for (const bar of document.querySelectorAll('.floating-input-bar')) {
      if (bar.dataset.sessionId === session.id) bar._paintAntigravityAccount?.();
    }
    scheduleFloatingBarState();
  }
  } finally {
    const localAfter = qdirKeyBefore !== null && session && sessions.get(session.id);
    if (localAfter && typeof activeSessionId !== 'undefined' && session.id === activeSessionId
        && typeof currentView !== 'undefined' && currentView === 'card'
        && typeof cardQuestionNavigator !== 'undefined') {
      const qdirKeyAfter = `${localAfter.transcriptPath || ''}|${localAfter.ccSessionId || ''}|${localAfter.codexSid || ''}|${localAfter.acpSid || ''}|${localAfter.kimiSid || ''}`;
      if (qdirKeyAfter !== qdirKeyBefore) cardQuestionNavigator.scheduleRefresh();
    }
    updateGate.finish();
  }
});

// --- Session persistence (dormant restore) ---
// Provider-native AI sessions persist across app restarts; PowerShell remains
// ephemeral. Dormant cards have no PTY and wake through the shared exact-resume
// contract (`ccSessionId`, `codexSid`, `geminiChatId` or `kimiSid`).
// The payload is every kept session (1400+ in real use, ~2.8 MB structured
// clone) and Main deep-compares all of it on arrival. While agents stream,
// something changes every second, so send 400 ms after the first change and
// then at most every 2 s. The timer reads the live sessions Map when it fires,
// so the newest state always goes out; flush callers bypass the wait.
const PERSIST_DELAY_MS = 400;
const PERSIST_MIN_INTERVAL_MS = 2000;
let persistDebounceTimer = null;
let lastPersistSentAt = 0;
const { createSessionProjectionCache } = require('../core/session-sidebar-state');
const cachePersistedSession = createSessionProjectionCache();
const cachePersistedMeeting = createSessionProjectionCache();
let previousPersistedSessions = null;
let previousPersistedMeetings = null;
const PERSIST_FULL_EVERY = 30;
let persistSeq = 0, persistBaseSeq = 0, persistSinceFull = 0;
// 只有上下文这类遥测变了：30 秒内保存一次就够（崩溃时最多丢最近 30 秒的上下文读数；正常关 Hub 有收尾保存）。
const TELEMETRY_PERSIST_MS = 30000;
let telemetryPersistTimer = null;
function scheduleTelemetryPersist() {
  if (telemetryPersistTimer || persistDebounceTimer) return;
  telemetryPersistTimer = setTimeout(() => { telemetryPersistTimer = null; schedulePersist(); }, TELEMETRY_PERSIST_MS);
}
ipcRenderer.on('persist-sessions:resync', () => { persistBaseSeq = 0; previousPersistedSessions = null; previousPersistedMeetings = null; schedulePersist(); });
function schedulePersist() {
  if (persistDebounceTimer) return;
  const delay = Math.max(PERSIST_DELAY_MS, lastPersistSentAt + PERSIST_MIN_INTERVAL_MS - Date.now());
  persistDebounceTimer = setTimeout(() => { persistDebounceTimer=null; persistWorkscene(); }, delay);
}
const dormantRows = require('./dormant-hydration');
const dormantHydration = dormantRows.createDormantHydration({ onReady: () => schedulePersist() });
const dormantMeetingHydration = dormantRows.createDormantHydration({ onReady: () => schedulePersist(), label: '群聊', idOf: row => row?.id });
// 读取出错的记录：保存时交回盘上原样，只带上用户改过的置顶 / 置底。
const damagedRecord = (raw, shown) => ({ ...raw, pinned: !!shown.pinned, bottomed: !!shown.bottomed && !shown.pinned });
function persistWorkscene(flush = false, forceFull = false) {
    if (!dormantHydration.canPersist()) return flush ? Promise.resolve({ ok: true, skipped: true }) : undefined;
    if (!dormantMeetingHydration.canPersist()) return flush ? Promise.resolve({ ok: true, skipped: true }) : undefined;
    if (flush && persistDebounceTimer) { clearTimeout(persistDebounceTimer);persistDebounceTimer=null; }
    if (telemetryPersistTimer) { clearTimeout(telemetryPersistTimer); telemetryPersistTimer = null; } // 这次保存已带上最新遥测
    lastPersistSentAt = Date.now();
    const list = [];
    for (const s of sessions.values()) {
      const damaged = s.status === 'dormant' && dormantHydration.rawOf(s);
      if (damaged) { list.push(cachePersistedSession(s, shown => damagedRecord(damaged, shown))); continue; }
      // 持久化白名单：AI 群聊会议 + 所有 AI kind（含 -resume 变体）。盘上已有的历史会话若种类不认识（旧版或未来版本写的），原样保留不误删。
      if (!s.meetingId && !isAiKind(s.kind) && s.kind !== 'claude-resume' && !(typeof s.kind === 'string' && s.kind.endsWith('-resume'))) {
        if (s.status === 'dormant' && dormantHydration.isPersisted?.(s)) {
          const raw = dormantHydration.rawRecordOf?.(s) || { ...s, hubId: s.id };
          list.push(cachePersistedSession(s, shown => damagedRecord(raw, shown)));
        }
        continue;
      }
      const project = s => ({
        hubId: s.id,
        title: s.title, titleRevision: Number(s.titleRevision) || 0,
        kind: s.kind,
        cwd: s.cwd || null,
        cwdFellBackFrom: s.cwdFellBackFrom || null,
        memoryLinkWarning: s.memoryLinkWarning || null,
        workspaceLabel: s.workspaceLabel || null,
        pinned: !!s.pinned,
        bottomed: !!s.bottomed && !s.pinned,
        ccSessionId: s.ccSessionId || null,
        ...(s.runtimeBackend === 'claude-stream-json' ? { nativeConfig: s.nativeConfig } : {}),
        transcriptPath: s.transcriptPath || null,
        meetingId: s.meetingId || null,
        lastMessageTime: s.lastMessageTime || Date.now(),
        lastOutputPreview: s.lastOutputPreview || '',
        unreadCount: s.unreadCount || 0,
        attentionState: s.attentionState || null,
        needsUserInput: !!s.needsUserInput,
        replyReady: !!s.replyReady,
        replyTier: s.replyTier || null,
        replyTierAt: typeof s.replyTierAt === 'number' ? s.replyTierAt : null,
        replyEverPinned: !!s.replyEverPinned,
        waitingReason: s.waitingReason || null,
        waitingText: s.waitingText || null,
        replyReadyText: s.replyReadyText || null,
        runStartedAt: typeof s.runStartedAt === 'number' ? s.runStartedAt : null,
        lastCompletedAt: typeof s.lastCompletedAt === 'number' ? s.lastCompletedAt : null,
        lastRunStartedAt: typeof s.lastRunStartedAt === 'number' ? s.lastRunStartedAt : null,
        lastRunDurationMs: typeof s.lastRunDurationMs === 'number' ? s.lastRunDurationMs : null,
        recentArtifacts: Array.isArray(s.recentArtifacts) ? s.recentArtifacts.slice(-8) : null,
        suspendedAt: s.suspendedAt || null,
        suspendReason: s.suspendReason || null,
        connectionIssue: s.connectionIssue && typeof s.connectionIssue === 'object'
          ? { ...s.connectionIssue }
          : null,
        _connectionIssueAck: s._connectionIssueAck && typeof s._connectionIssueAck === 'object'
          ? { ...s._connectionIssueAck }
          : null,
        ...require('../core/session-model-pin').modelPinFields(s),
        currentModel: s.currentModel || null,
        ...(typeof s.codeagentModelPick === 'boolean' ? { codeagentModelPick: s.codeagentModelPick } : {}),
        ...(s.codeagentActualModel ? { codeagentActualModel: s.codeagentActualModel } : {}),
        ...(s.codeagentRequestedModel ? { codeagentRequestedModel: s.codeagentRequestedModel } : {}),
        ...(s.codeagentLaunchModel ? { codeagentLaunchModel: s.codeagentLaunchModel } : {}),
        ...(s.codeagentRouteModel ? { codeagentRouteModel: s.codeagentRouteModel } : {}),
        ...(s.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: s.codeagentForkSourceSessionId } : {}),
        ...(s.codeagentPrefixFork ? { codeagentPrefixFork: s.codeagentPrefixFork } : {}),
        ...(s.codeagentConfigDir ? { codeagentConfigDir: s.codeagentConfigDir } : {}),
        ...(s.codeagentRunMode ? { codeagentRunMode: s.codeagentRunMode } : {}),
        // 远程会话的服务器设置随会话落盘：否则重启后只剩 codeagentRunMode:'serve'，会被当成本机卡片模式会话（#157 右键菜单据此判断）。
        ...(s.codeagentRemote ? { codeagentRemote: s.codeagentRemote } : {}),
        // 功能选了 CodeAgent-Lite 的后台会话：Lite 标记与功能选型随会话落盘，重启后仍走共享 serve、不被当成选型已变。
        ...(s.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}),
        ...(s.codeagentServeFallbackReason && s.codeagentRunMode !== 'serve' ? { codeagentServeFallbackReason: s.codeagentServeFallbackReason } : {}),
        ...(s.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
        ...(s.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(s.memberMcpRoots) && s.memberMcpRoots.length ? { memberMcpRoots: s.memberMcpRoots.slice(0, 8).map(String) } : {}),
        ...(s.channelPrimary === 'structured' ? { channelPrimary: 'structured', channel: s.channel || null, channelFence: s.channelFence || null, ...(s.channelManual === true ? { channelManual: true } : {}) } : {}),
        ...(s.featureAgent ? { featureAgent: s.featureAgent, featureAgentChoice: s.featureAgentChoice || '' } : {}),
        ...(s.codeagentPoolAccount ? { codeagentPoolAccount: s.codeagentPoolAccount, codeagentPoolLabel: s.codeagentPoolLabel || '' } : {}),
        ...(s.companyRoute ? { companyRoute: s.companyRoute } : {}),
        ...(s.companyUpstream ? { companyUpstream: s.companyUpstream } : {}),
        ...(s.companyGatewayId ? { companyGatewayId: s.companyGatewayId } : {}),
        ...require('../core/cli-api-profiles').metadata(s),
        ...(s.companyProxyAccount ? { companyProxyAccount: s.companyProxyAccount, companyProxyLabel: s.companyProxyLabel || '' } : {}),
        effort: s.effort || null,
        contextPct: typeof s.contextPct === 'number' ? s.contextPct : null,
        contextUsed: typeof s.contextUsed === 'number' ? s.contextUsed : null,
        sessionUsage: s.sessionUsage || null,
        contextMax: typeof s.contextMax === 'number' ? s.contextMax : null,
        ...(s.contextWindowOverride ? { contextWindowOverride: s.contextWindowOverride } : {}),
        contextEffectiveMax: typeof s.contextEffectiveMax === 'number' ? s.contextEffectiveMax : null,
        contextEffectiveObservedAt: typeof s.contextEffectiveObservedAt === 'number'
          ? s.contextEffectiveObservedAt
          : null,
        userRenamed: !!s.userRenamed,
        autoTitleGenerated: !!s.autoTitleGenerated,
        branchSourceSessionId: s.branchSourceSessionId || null,
        branchIndex: Number.isInteger(Number(s.branchIndex)) && Number(s.branchIndex) > 0
          ? Number(s.branchIndex)
          : null,
        branchAutoTitlePending: !!s.branchAutoTitlePending,
        // T10: include resume-meta in persist payload so main.js merge has the latest
        codexSid: s.codexSid || null,
        acpSid:s.acpSid || null,acpProfileId:s.acpProfileId || null,acpCapabilities:s.acpCapabilities || null,
        runtimeBackend: s.runtimeBackend || null,
        nativeRuntime: s.nativeRuntime || null,
        // PTY 会话的原生后端与快照是故意置空的；带上标记，落盘时才不会继承原生时代的旧值。
        agentRuntime: s.agentRuntime === 'pty' ? 'pty' : null,
        codexApprovalPolicy: s.codexApprovalPolicy || null,
        codexSandbox: s.codexSandbox || null,
        codexSessionsRoot: s.codexSessionsRoot || null,
        codexAllowMtimeFallback: !!s.codexAllowMtimeFallback,
        codexProfile: s.codexProfile || null,
        ...claudeSessionAccountMeta(s),
        codexProfileLabel: s.codexProfileLabel || null,
        codexAccountPinned: s.codexAccountPinned === true,
        codexAutoSwitch: s.codexAutoSwitch === true,
        codexAuthGeneration: s.codexAuthGeneration || 0,
        deepseekRoute: s.deepseekRoute || null,
        mcpProfile: s.mcpProfile || null,
        permissionMode: s.permissionMode || null,
        fastMode: typeof s.fastMode === 'boolean' ? s.fastMode : null,
        codexSpeedTier: s.codexSpeedTier || null,
        ...(s.taskMode && require('../core/task-mode').modeFor(s) ? { taskMode: s.taskMode } : {}),
        ...(['none', 'all'].includes(s.codeagentTools) ? { codeagentTools: s.codeagentTools } : {}),
        geminiChatId: s.geminiChatId || null,
        geminiProjectHash: s.geminiProjectHash || null,
        geminiProjectRoot: s.geminiProjectRoot || null,
        antigravityProfile: s.antigravityProfile || undefined,
        antigravityProfileLabel: s.antigravityProfileLabel || undefined,
        kimiSid: s.kimiSid || null,
        kimiSessionDir: s.kimiSessionDir || null,
        purpose: s.purpose || null,
        ...(s.visitorAccess ? { visitorAccess: s.visitorAccess } : {}),
        ...(s.hubTeamMember ? { hubTeamMember: true } : {}),
        ...(s.hubTeamLead ? { hubTeamLead: true } : {}),
        ...(s.meetingId && s.groupChatMember === true ? { groupChatMember: true } : {}),
        ...(s.cardRunMode === 'card' ? { cardRunMode: 'card', ...(s.cardScope ? { cardScope: s.cardScope } : {}), ...(s.cardFallback === true ? { cardFallback: true } : {}) } : {}),
        researchSessionId: s.researchSessionId || null,
        hiddenFromSidebar: !!s.hiddenFromSidebar,
        completionNotificationEnabled: s.completionNotificationEnabled === true,
      });
      // Keep the legacy Date.now() fallback live for records without an activity
      // timestamp; ordinary restored sessions reuse their persisted projection.
      list.push(s.lastMessageTime ? cachePersistedSession(s, project) : project(s));
    }
        //   slotSpecs/covenantText 全被剥掉 → 写残 state.json → 重启后 restoreMeeting fallback
    //   scene='general'，所有 AI 群聊退化为通用场景（投研 ResearchAgent MCP 不挂入）。
    //   修：补全所有 createMeeting 写入 + setMeetingContext 维护的持久化字段。
    //   main.js persist-sessions handler 端加了 fallback 兜底，但渲染端先把字段补全是第一道防线。
    const projectMeeting = m => ({
      id: m.id, type: 'meeting', title: m.title, titleRevision: Number(m.titleRevision) || 0, subSessions: m.subSessions,
      layout: m.layout, focusedSub: m.focusedSub, syncContext: m.syncContext,
      sendTarget: m.sendTarget, createdAt: m.createdAt, lastMessageTime: m.lastMessageTime,
      lastCompletedAt: typeof m.lastCompletedAt === 'number' ? m.lastCompletedAt : null,
      pinned: !!m.pinned, bottomed: !!m.bottomed && !m.pinned, lastScene: m.lastScene || null,
      scene: m.scene, mode: m.mode,
      ...require('../core/group-scene-hint').sceneHintFields(m.sceneHint),
      userRenamed: !!m.userRenamed,
      autoTitlePending: !!m.autoTitlePending,
      autoTitleGenerated: !!m.autoTitleGenerated,
      workspace: m.workspace || null,
      workspaceLabel: m.workspaceLabel || null,
      participants: Array.isArray(m.participants) ? m.participants : null,
      slotSpecs: Array.isArray(m.slotSpecs) ? m.slotSpecs : null,
      covenantText: m.covenantText || '',
      serialWorkflow: (m.serialWorkflow && typeof m.serialWorkflow === 'object') ? m.serialWorkflow : null,
      orchestration: (m.orchestration && typeof m.orchestration === 'object') ? m.orchestration : null,
      completionNotificationEnabled: m.completionNotificationEnabled === true,
      // 群级「回答来源」（2026-12-06）：只存 file / transcript，默认存 null；主进程以自己的值为准。
      answerSource: m.answerSource === 'file' || m.answerSource === 'transcript' ? m.answerSource : null,
      memberPermissionMode: m.memberPermissionMode === 'open' || m.memberPermissionMode === 'safe' ? m.memberPermissionMode : null,
      replyMode: m.replyMode === 'relay' ? 'relay' : 'parallel',
      relayOrder: Array.isArray(m.relayOrder) && m.relayOrder.length ? m.relayOrder.slice() : null,
    });
    const meetingList = Object.values(meetings).map(m => {
      const damaged = dormantMeetingHydration.rawOf(m);
      return cachePersistedMeeting(m, damaged ? shown => damagedRecord(damaged, shown) : projectMeeting);
    });
    // 显式保存后：主进程不留底稿，这边也清掉引用缓存，下一次一律整份、不会因引用相同被跳过（审查建议 2）。
    if (flush) { persistBaseSeq = 0; previousPersistedSessions = null; previousPersistedMeetings = null; return ipcRenderer.invoke('persist-sessions:flush', list, meetingList); }
    if (previousPersistedSessions && meetingList.length === previousPersistedMeetings.length
        && meetingList.every((row, i) => row === previousPersistedMeetings[i])
        && list.length === previousPersistedSessions.length
        && list.every((row, i) => row === previousPersistedSessions[i])) return;
    const seq = ++persistSeq;
    const ids = list.map(row => row.hubId), meetingIds = meetingList.map(row => row.id);
    const canDelta = persistBaseSeq && !forceFull && previousPersistedSessions && previousPersistedMeetings
      && persistSinceFull < PERSIST_FULL_EVERY && new Set(ids).size === ids.length && new Set(meetingIds).size === meetingIds.length;
    if (canDelta) {
      const sentRows = new Set(previousPersistedSessions), sentMeetings = new Set(previousPersistedMeetings);
      ipcRenderer.send('persist-sessions:delta', { base: persistBaseSeq, seq, order: ids, meetingOrder: meetingIds,
        changed: list.filter(row => !sentRows.has(row)), changedMeetings: meetingList.filter(row => !sentMeetings.has(row)) });
      persistSinceFull++;
    } else {
      ipcRenderer.send('persist-sessions', list, meetingList, { seq });
      persistSinceFull = 0;
    }
    persistBaseSeq = seq;
    previousPersistedSessions = list;
    previousPersistedMeetings = meetingList;
}
// 暴露给 meeting-room.js 等 renderer 子模块：配置变更后可主动落 state.json
window.schedulePersist = schedulePersist;
// Hub shutdown: send the newest workscene immediately instead of waiting out
// the persist throttle, so the final save carries the last few seconds.
// The ack goes out after persist-sessions on the same channel order, so Main
// knows the workscene arrived before it runs the final save.
ipcRenderer.on('hub:flush-workscene', (_event, { requestId, strict = false } = {}) => {
  if (persistDebounceTimer) { clearTimeout(persistDebounceTimer); persistDebounceTimer = null; }
  // 关窗/退出/重启前先把防抖输入框草稿刷进控制器并等待落盘（800ms 上限，不突破主进程 1500ms 预算，修 P0-2）。
  const draftFlush = typeof flushAllComposerDraftsAsync === 'function' ? flushAllComposerDraftsAsync(800) : null;
  if (!strict) {
    const finishNonStrict = () => {
      // 关 Hub 前的最后一次保存发整份：不依赖主进程手里的底稿，序号对不上也不会丢最后几秒。
      try { previousPersistedSessions = null; persistWorkscene(false, true); }
      finally { ipcRenderer.send('hub:flush-workscene:done', requestId); }
    };
    if (draftFlush && typeof draftFlush.then === 'function') {
      draftFlush.catch(() => {}).finally(finishNonStrict);
      return;
    }
    finishNonStrict();
    return;
  }
  Promise.resolve(draftFlush).catch(() => {}).then(() => {
    previousPersistedSessions = null;
    return persistWorkscene(true, true);
  }).then(
    res => ipcRenderer.send('hub:flush-workscene:done', requestId, res && res.skipped
      ? { ok: false, error: '历史会话列表尚未加载完成，暂不重启以免覆盖数据' }
      : { ok: true }),
    err => ipcRenderer.send('hub:flush-workscene:done', requestId, { ok: false, error: err && err.message ? err.message : String(err) })
  );
});

// 等任务答完再退出 / 重启的等待条（Issue #181）
try { require('./quit-guard-banner').createQuitGuardBanner({ document, ipcRenderer }); } catch (error) { console.warn('[quit-guard] 等待条没建起来：', error && error.message); }
const restartController = require('./hub-restart-controller').createHubRestartController({document,ipcRenderer,
  // 恢复后要核对的会话：「打开」直接切过去（与侧栏点开同一入口）。
  openSession:id => openSessionById(id),
  flush:async () => {
    // 先把输入栏防抖窗口内尚未采集的草稿同步推进控制器，再统一等待落盘。
    composerDraftDebouncer.flushAll();
    // 单个会话草稿存不下不拖垮重启：各自 flush，失败的记一笔，其余照常。
    const results = await Promise.allSettled([...nativeDraftControllers.values()].map(controller=>controller.flush()));
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length) console.warn('[native-draft] 重启前有', failed.length, '个会话草稿没存下：', failed.map(r => r.reason?.message).join('；'));
    await persistWorkscene(true);
  },
  getView:() => ({activeSessionId,meetingId:window.MeetingRoom?.getActiveMeetingId?.() || null,
    waitingSessionIds:[...sessions.values()].filter(s=>getSessionRuntimeTruth(s).state===RUNTIME_WAITING).map(s=>s.id)}),
  restoreView:async view => {
    if (view.meetingId && meetings[view.meetingId]) {
      // 加载失败点「重试」：重新走一遍恢复（加载完再 openMeeting），不只把脚本加载回来。
      const reopen = async () => { const room = await ensureMeetingRoom({ notice: true, onRetry: () => { void reopen().catch(() => {}); } }); await room.openMeeting(view.meetingId,meetings[view.meetingId]); };
      await reopen();
    } else if (view.activeSessionId && sessions.has(view.activeSessionId) && sessions.get(view.activeSessionId).status !== 'dormant') await selectSession(view.activeSessionId);
  },
});

// Wake a dormant session: call main to spawn PTY with --resume, then wait for
// session-created which will replace the dormant entry.
// 唤醒即可读、可打字：休眠会话点开就画卡片历史（只读磁盘记录，不起进程）和输入框；session-created 到达后
// showTerminal 原地换成活会话（keepOptimistic 保留排队气泡）。只在卡片视图做，终端视图偏好与只读会话照旧占位。
// 把光标放进这个会话的输入框末尾：立刻放一次（点下就能打字），下一拍再补一次（防终端挂载时把焦点拿回去）；
// 用户正在别处可见的输入框里打字时不抢（例如弹窗、搜索框）。
function focusSessionComposer(id) {
  const apply = () => {
    if (activeSessionId !== id) return;
    const box = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === id)?.querySelector('.floating-input-box');
    if (!box || document.activeElement === box) return;
    const current = document.activeElement;
    const typingElsewhere = current && current !== document.body && current.isConnected && current.offsetParent !== null
      && !current.closest?.('.floating-input-bar') && (current.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(current.tagName));
    if (typingElsewhere) return;
    box.focus();
    placeCaretAtContenteditableEnd(box);
  };
  apply();
  setTimeout(apply, 0);
}

// 账号用不了（会员到期、风控封禁、登录过期、账号已删）的休眠会话：只读看历史，不起进程，输入框换成只读条（2026-12-14）。
// 只记在本窗口内存里：账号恢复后点只读条上的「重试」，或重开 Hub，就照常唤醒；会话一旦活了就不再看这张表。
const accountLockedSessions = new Map();
// 会话活过来了（任何入口唤醒成功）：账号锁作废，下次休眠后点开照常唤醒（审查 P2-1）。
ipcRenderer.on('session-created', (_e, data) => { const id = data && data.session && data.session.id; if (id) accountLockedSessions.delete(id); });
function accountUnavailableReason(error) {
  const text = String((error && error.message) || error || '');
  return error?.code === 'account_blocked' || /账号已标记|账号配置不存在|登录凭据已过期|需要重新登录|已移出号池|需要号主重新登录/.test(text) ? text : '';
}
function lockSessionForAccount(id, error) {
  // 主进程抛回来的错误带「Error invoking remote method 'resume-session': Error: 」前缀，只留给人看的那句。
  const reason = accountUnavailableReason(error).replace(/^Error invoking remote method '[^']*':\s*(?:\w*Error:\s*)?/, '');
  if (!id || !reason) return false;
  accountLockedSessions.set(id, reason);
  return true;
}
function isAccountLocked(id, session = sessions.get(id)) {
  return !!session && session.status === 'dormant' && accountLockedSessions.has(id);
}
function mountAccountLockedBar(sessionId, termContainer) {
  const bar = document.createElement('div');
  bar.className = 'account-locked-bar';
  bar.dataset.sessionId = sessionId;
  bar.innerHTML = '<div class="alb-inner"><span class="alb-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg></span>'
    + '<div class="alb-text"><b>只读查看</b><span class="alb-reason"></span><span class="alb-info"></span><small>记录完整可看、可复制；账号恢复后点「重试」接着聊，原记录不动。</small></div>'
    + '<button type="button" class="alb-copy" hidden>复制没发出的话</button><button type="button" class="alb-retry">重试</button></div>';
  bar.querySelector('.alb-reason').textContent = accountLockedSessions.get(sessionId) || '这段对话所属的账号现在用不了';
  bar.querySelector('.alb-info').dataset.sessionId = sessionId;
  queueMicrotask(paintComposerRoutes);
  // 有没发出的草稿：提示一句并能复制（草稿本身也留着，重试后回到输入框）。
  const draft = floatingInputDrafts.get(sessionId) || '';
  if (draft) {
    const copy = bar.querySelector('.alb-copy');
    copy.hidden = false;
    bar.querySelector('.alb-text small').textContent = '你没发出的话已存为草稿，账号恢复后点「重试」会放回输入框；也可以先复制走。';
    copy.addEventListener('click', () => { void clipboardController.copyText(draft, { source: 'account-locked-draft' }).then(result => { copy.textContent = result?.ok === false ? '复制失败' : '已复制'; }); });
  }
  bar.querySelector('.alb-retry').addEventListener('click', () => {
    accountLockedSessions.delete(sessionId);
    if (activeSessionId === sessionId) showDormantWakeCard(sessionId, { focus: true });
    void wakeDormantChecked(sessionId);
  });
  const panel = termContainer.closest('.terminal-panel');
  (panel || termContainer).appendChild(bar);
  // 和输入框一样占住底部：卡片层按 --fi-bar-h 让出这条的高度，不盖住它。
  const chrome = observeTerminalPanelChrome(panel, bar);
  return { element: bar, dispose() { try { chrome?.disconnect?.(); } catch {} bar.remove(); } };
}

function showDormantWakeCard(id, { keepOptimistic = false, focus = true } = {}) {
  const session = sessions.get(id);
  if (!session || session.status !== 'dormant' || session.readOnly || session.kind === 'powershell') return false;
  // 账号用不了的会话起不了终端：不管上次停在哪种视图，都按卡片只读显示（Antigravity 审查 P1-7）。
  if (selectionViewModeForSession(id, session) !== 'card' && !isAccountLocked(id, session)) return false;
  try {
    applyViewMode('card', { remember: false, skipPreviousCardCapture: true });
    showTerminal(id, { focus, forceScrollBottom: true, keepOptimistic });
    wakeSurface.paint();
    if (focus) focusSessionComposer(id);
    return true;
  } catch (error) {
    console.warn('[wake-card] early card failed, falling back to placeholder:', error);
    return false;
  }
}

// 发起唤醒并把每一步写进状态行；失败时历史和输入框留着，状态行给「重试」（不再整屏换成报错）。
async function startDormantWake(id, opts = {}, { wakeCard = false } = {}) {
  wakeSurface.begin(id, 'starting');
  try {
    const resumed = await resumeDormantSession(id, opts);
    wakeSurface.settle(id, 'ok');
    return resumed;
  } catch (error) {
    console.warn('[resume-session] dormant wake failed:', error);
    wakeSurface.fail(id, error);
    // 账号用不了：状态行的「唤醒没有成功」换成输入框位置的只读条（写明原因、可重试）。
    if (lockSessionForAccount(id, error)) {
      wakeSurface.clear(id);
      // 唤醒期间打的字、排队的话：等它们退回输入框后存成草稿，再换成只读条；账号恢复后点「重试」输入框回来，草稿也在（Antigravity 审查 P0）。
      setTimeout(() => {
        const box = [...document.querySelectorAll('.floating-input-bar')].find(bar => bar.dataset.sessionId === id)?.querySelector('.floating-input-box');
        if (box) saveFloatingInputDraft(id, box);
        if (activeSessionId === id && sessions.get(id)?.status === 'dormant' && isAccountLocked(id) && !showDormantWakeCard(id, { focus: false, keepOptimistic: true })) {
          const session = sessions.get(id);
          if (session) showDormantResumePlaceholder(session, error);
        }
      }, 0);
    }
    throw error;
  }
}

// 状态行「重试」与发消息触发的唤醒：先做和点开同样的占用检查，再发起唤醒；不闪整屏占位。
async function wakeDormantChecked(id) {
  if (_pendingDormantResumes.has(id)) return;
  wakeSurface.begin(id, 'checking');
  let opening;
  try { opening = await ipcRenderer.invoke('session:open-status', id, { reconcile: true }); }
  catch (error) { opening = { available: false, message: error.message || String(error) }; }
  if (_pendingDormantResumes.has(id)) return;
  if (sessions.get(id)?.status !== 'dormant') { wakeSurface.settle(id, 'ok'); return; }
  if (!opening?.available) { wakeSurface.fail(id, new Error(opening?.message || '会话占用状态暂时无法确认')); return; }
  await startDormantWake(id, { forceScrollBottom: true }, { wakeCard: true }).catch(() => {});
}

// 输入框在唤醒期间（或唤醒失败后）发话：先等唤醒完成，再走原来的发送路径。没在唤醒就顺手发起一次。
// 返回 'ok' 继续发送；其他值表示没发出去（调用方撤气泡、放回原文）。
// 发送结果回来时，原来那份输入栏可能已被唤醒完成时的重建换掉：换成此刻页面上这个会话的输入框、输入栏和会话对象。
// 原来那份还在页面上（没经过唤醒的普通发送）就原样用它。
function liveComposerFor(sessionId, inputBox, bar, session) {
  if (!inputBox || inputBox.isConnected !== false) return { inputBox, bar, session };
  const liveBar = [...document.querySelectorAll('.floating-input-bar')].find(b => b.dataset.sessionId === sessionId);
  const liveBox = liveBar?.querySelector('.floating-input-box');
  return { inputBox: liveBox || inputBox, bar: liveBox ? liveBar : bar, session: sessions.get(sessionId) || session };
}

async function awaitDormantWakeForSend(sessionId, optimisticCard) {
  const session = sessions.get(sessionId);
  if (!session) return 'gone';
  if (session.status !== 'dormant' && !_pendingDormantResumes.has(sessionId)) return 'ok';
  let chip = null;
  if (optimisticCard?.querySelector) {
    chip = document.createElement('span');
    chip.className = 'turn-branch-chip channel-queued-chip wake-queued-chip';
    chip.textContent = '排队中 · 唤醒后自动发送';
    chip.title = '会话正在唤醒；这句话唤醒完成后按顺序自动发出，不会丢、不会重复发';
    (optimisticCard.querySelector('.turn-head') || optimisticCard).appendChild(chip);
  }
  if (!wakeSurface.isWaking(sessionId) && !_pendingDormantResumes.has(sessionId)) {
    wakeSurface.begin(sessionId, 'checking');
    void wakeDormantChecked(sessionId);
  }
  const outcome = await wakeSurface.waitAwake(sessionId);
  chip?.remove();
  const now = sessions.get(sessionId);
  if (!now) return 'gone';
  if (outcome === 'ok' && now.status === 'dormant') return 'failed';
  return outcome;
}

async function resumeDormantSession(hubId, opts = {}) {
  dormantResumeWatch.start(hubId);
  const existingPending = _pendingDormantResumes.get(hubId);
  if (existingPending) {
    if (opts.forceScrollBottom === true) existingPending.forceScrollBottom = true;
    if (opts.selectIntent != null) existingPending.selectIntent = opts.selectIntent;
    return existingPending.promise || null;
  }
  const dormant = sessions.get(hubId);
  if (!dormant || dormant.status !== 'dormant') {
    dormantResumeWatch.finish(hubId);
    return dormant || null;
  }
  const pendingResume = {
    forceScrollBottom: opts.forceScrollBottom === true,
    selectIntent: opts.selectIntent ?? null,
    promise: null,
  };
  _pendingDormantResumes.set(hubId, pendingResume);
  dormant._resumePending = !dormantResumeWatch.isTimedOut(hubId);
  paintSidebarResumePending(hubId, dormant._resumePending);
  scheduleSessionListRender();
  // Keep title / pinned / preview so UI stays stable through the resume.
  let resumed;
  try {
    // Dormant wake, workspace archive and right-click Restart share one exact
    // provider-native metadata contract.  This prevents Codex-only fields such
    // as profile / MCP policy / rollout root from disappearing on one path.
    pendingResume.promise = ipcRenderer.invoke('resume-session', buildSessionResumeMeta(dormant), { retry: opts.resumeRetry === true });
    resumed = await pendingResume.promise;
    if (!resumed || resumed.id !== hubId) throw new Error('会话未能启动，原有记录已保留。请重试或新建会话。');
  } catch (error) {
    dormantResumeWatch.finish(hubId);
    if (_pendingDormantResumes.get(hubId) === pendingResume) {
      _pendingDormantResumes.delete(hubId);
    }
    dormant._resumePending = false;
    paintSidebarResumePending(hubId, false);
    scheduleSessionListRender();
    // 唤醒途中用户把会话永久删了：主进程拒绝再拉起（session-deleted），这里安静结束，不弹「未能启动」。
    if (!sessions.has(hubId)) return null;
    throw error;
  }
  dormantResumeWatch.finish(hubId);
  if (resumed && resumed.cwdFellBackFrom) {
    // 2026-12-07：右下角小提示，正文一句人话；完整路径收进「查看技术详情」，不在正文里露长路径。
    require('./ui-feedback').showHubAlert('原工作目录已不存在，会话已在备用目录打开。请先重新指定工作目录或归档，再继续写文件。', {
      title: '工作目录已变更', detail: ['原目录：' + resumed.cwdFellBackFrom, '现目录：' + resumed.cwd].join('\n'), assist: false, sticky: true });
  }
  // v0.13 · P0 #2: 不再反向清零 dormant 累积的 unread。睡前积压的对话用户还
  // 没看 → 应保留到真正进入终端；普通会话由 session-created 展示终端时清零，
  // 群聊成员的后台唤醒则等用户 selectSession 后再清零。
  const s = sessions.get(hubId);
  // ipcRenderer.invoke 的响应与 session-created 推送是两条消息；响应极快时
  // 推送未必已经更新本地 Map。先用返回值做幂等合并，防止紧邻的下一步
  // 仍把同一 hubId 当 dormant 再启动一次 PTY。
  if (s && resumed && s.status === 'dormant') {
    sessions.set(hubId, {
      ...s,
      ...resumed,
      status: 'idle',
      _resumePending: false,
      pinned: !!s.pinned,
      bottomed: !!s.bottomed && !s.pinned,
      unreadCount: s.unreadCount || 0,
      suspendedAt: null,
      suspendReason: null,
      ccSessionId: resumed.ccSessionId || s.ccSessionId,
      transcriptPath: resumed.transcriptPath || s.transcriptPath,
      lastOutputPreview: s.lastOutputPreview,
    });
    // C30b：同 session-created，以恢复出来的会话对象为准同步回落原因（复审 P1-3）。
    if (require('../renderer/codeagent-fallback-notice').applyRunModeFields(sessions.get(hubId), resumed, require('../core/ai-kinds').isCodeAgentKind, { full: true }) && hubId === activeSessionId && typeof syncFallbackNotice === 'function') syncFallbackNotice();
  }
  if (s) scheduleSessionListRender();
  // IPC 回包先于推送时也接回当前会话，移除等待/超时占位（保住唤醒期间排队的气泡与正在打的字）。
  if (s?.status === 'dormant' && activeSessionId === hubId
      && (pendingResume.selectIntent == null || pendingResume.selectIntent === sessionOpenIntent || !userLeftSession(hubId))) {
    preserveWakeComposer(hubId);
    void selectSession(hubId, { forceScrollBottom: pendingResume.forceScrollBottom });
  }
  return resumed || null;
}
window.resumeDormantSession = resumeDormantSession;

function createSecondarySessionView(sessionId, panel, options = {}) {
  const session = sessions.get(sessionId);
  return require('./split-session-view').createSplitSessionView({
    document, window, sessionId, panel,
    rendererOptions: {
      navigator, CSS, marked, DOMPurify, formatAbsoluteTime, normalizeMarkdownPathBreaks, escapeHtml,
      copyText: (text, options) => clipboardController.copyText(text, options),
      wrapPathLinksInElement, getSessionContext: id => sessions.get(id),
      openAttachment: (target, opts) => openPathInHub(target, opts),
      readToolResult: reference => ipcRenderer.invoke(reference.source === 'claude-stream-json' ? 'claude-native:tool-result' : reference.source === 'claude-transcript-file' ? 'claude-transcript:tool-result' : reference.source === 'codex-app-server' ? 'codex-native:tool-result' : 'acp:tool-result', reference),
      renderMathInElement: window.renderMathInElement,
      notify: (message, level) => showPreviewNotice(message, level),
      enableWebHandoff: true,
    },
    services: {
      ipc: ipcRenderer,
      session: () => sessions.get(sessionId),
      initialMode: () => options.groupMember ? 'card' : selectionViewModeForSession(sessionId, session),
      parse: payload => ipcRenderer.invoke('parse-session-transcript', payload),
      welcome: value => options.groupMember ? '<div class="split-empty"><strong>等待成员回复</strong><p>在下方群聊输入框提问，此处显示该成员的完整记录。</p></div>' : require('./session-welcome').renderSessionWelcome(value, escapeHtml),
      mountTerminal(host, pane) {
        const cached = getOrCreateTerminal(sessionId);
        const container = document.createElement('div'); container.className = 'terminal-container';
        host.prepend(container); container.append(cached.container); cached.container.style.display = 'block';
        if (!cached.opened) {
          cached.terminal.open(cached.container); cached.opened = true; installHiddenRenderGuard(cached.terminal); installSharedWidthCache(cached.terminal);
          setupImageHover(cached.terminal, cached.container);
          void hydrateTerminalFromSnapshot(sessionId, cached);
        }
        if (cached._floatingInput) { cached._floatingInput.dispose(); cached._floatingInput = null; }
        const input = session.readOnly || options.groupMember ? null : mountFloatingInput(sessionId, container, cached.terminal, pane);
        cached._floatingInput = input;
        const memberControls = options.groupMember ? createCodexNativeControls({ document, sessionId,
          invoke: (channel, payload) => ipcRenderer.invoke(channel, payload), openExternal: url => shell.openExternal(url) }) : null;
        const memberClaudeControls = options.groupMember ? require('./claude-native-controls').createClaudeNativeControls({ sessionId, ipcRenderer,
          onHistory: pane.history,
          onRestoreDraft: record => {
            if ((record.content || []).some(block => block.type !== 'text')) throw new Error('请从成员历史核对并恢复附件');
            const box = document.getElementById('mr-input-box');
            if (box.textContent.trim()) throw new Error('群聊输入框已有草稿，请先保存或发送');
            const m = MeetingRoom.getMeetingData(MeetingRoom.getActiveMeetingId());
            const index = m.subSessions.indexOf(sessionId);
            box.textContent = '@' + (m.slotSpecs?.[index]?.memberId || 'm' + (index + 1)) + ' ' + record.text;
            box.dispatchEvent(new Event('input', { bubbles:true })); box.focus();
          } }) : null;
        for (const control of [memberControls, memberClaudeControls]) if (control) { host.append(control.element); control.update(sessions.get(sessionId)); }
        if (isNativeAgent(session)) {
          cached._codexBackstage ||= createCodexBackstage({ document, ipcRenderer, sessionId,
            getSession: () => sessions.get(sessionId),
            renderProse: text => DOMPurify.sanitize(marked.parse(text, { async: false }), { FORBID_TAGS: ['img', 'video', 'audio', 'iframe'] }),
            onModeChange: mode => {
              cached._backstageReadable = mode !== 'legacy';
              const shownInPrimary = activeSessionId === sessionId && !primaryTerminalDormant();
              const shownInSecondary = !!(sessionSplit?.isVisible?.(sessionId) && sessionSplit.secondary()?.mode() === 'pty');
              if (!cached._backstageReadable && (shownInPrimary || shownInSecondary)) loadGpuRenderer(cached);
              else unloadGpuRenderer(cached);
            },
            focusComposer: () => host.querySelector('.floating-input-box')?.focus(),
          });
          cached._codexBackstage.mount(container);
          if (session?.channelPrimary === 'structured') {
            if (!_channelStateFetched.has(sessionId)) { _channelStateFetched.add(sessionId); void channelUi.refreshState(sessionId); }
            cached._codexBackstage.setChannel?.(channelUi.statusFor(session));
          }
        }
        let shown = true, viewMode = 'card', disposed = false, legacyReattachSeq = 0;
        const resize = () => {
          if (!shown || !cached.container.isConnected) return;
          scheduleFitAndResizeTerminal(sessionId, cached);
        };
        const observer = new ResizeObserver(resize); observer.observe(container);
        return {
          resize,
          setMode(mode, visible) {
            if (mode !== 'card' || !visible) { host.querySelector('.floating-input-bar')?._codeagentSkills?.close(); host.querySelector('.floating-input-bar')?._slashPicker?.close(); host.querySelector('.floating-input-box')?._matePicker?.close(); }
            if (visible && mode === 'card' && viewMode !== 'card') void host.querySelector('.floating-input-bar')?._codeagentSkills?.refresh();
            const wasHiddenPty = !shown && viewMode === 'pty';
            viewMode = mode; shown = visible;
            cached._codexBackstage?.setVisible(visible && mode === 'pty');
            if (!options.groupMember) {
              if (mode !== 'pty') _secondaryDeferredOpen.delete(sessionId);
              const curSession = sessions.get(sessionId);
              const ch = curSession ? channelUi.statusFor(curSession)?.channel : null;
              if (visible && mode === 'pty') {
                if (ch === 'pty' || ch === 'pty-attached') {
                  window.__hubReportMemberChannelView(sessionId, true);
                } else if (wasHiddenPty && backstageMatrix.sessionChannelClass(curSession) === 'legacy-pilot') {
                  const seq = ++legacyReattachSeq;
                  void window.__hubEnsureMemberRealTerminal(sessionId).then(() => {
                    if (disposed || seq !== legacyReattachSeq || !shown || viewMode !== 'pty') {
                      if (!shouldHoldSecondaryLegacyTerminal(sessionId)) window.__hubReleaseMemberRealTerminal(sessionId);
                      return;
                    }
                    cached._codexBackstage?.showTerminal?.();
                    loadGpuRenderer(cached);
                  }).catch(() => {});
                }
              } else {
                legacyReattachSeq += 1;
                window.__hubReportMemberChannelView(sessionId, false);
                window.__hubReleaseMemberRealTerminal(sessionId);
              }
            }
            if (visible && mode === 'pty' && !cached._backstageReadable) loadGpuRenderer(cached); else unloadGpuRenderer(cached);
            // 会话先在主窗口看过卡片时，终端被停在「压在卡片后面，不画」；右屏 / 成员视图切到终端要恢复绘制，否则有内容也是一片空白。
            if (visible && mode === 'pty') setBehindCardsPaused(cached.terminal, false);
            else if (BACKSTAGE_KEEPS_TERMINAL) setBehindCardsPaused(cached.terminal, true); // 回到卡片就停画，与主窗口一致
            resize();
          },
          updateStatus({clockOnly=false,now=Date.now()}={}) {
            const current = sessions.get(sessionId);
            if (current) memberControls?.update(current);
            if (current) memberClaudeControls?.update(current);
            const bar = host.querySelector('.floating-input-bar');
            if (current) {
              if(clockOnly)bar?._paintComposerClock?.(current,now);
              else bar?._paintComposer?.(current,now);
            }
            if (viewMode === 'pty') cached._codexBackstage?.updateStatus();
          },
          dispose() {
            disposed = true;
            legacyReattachSeq += 1;
            observer.disconnect(); input?.dispose();
            memberControls?.element.remove();
            memberClaudeControls?.element.remove();
            if (cached._floatingInput === input) cached._floatingInput = null;
            if (!options.groupMember) {
              _secondaryDeferredOpen.delete(sessionId);
              window.__hubReportMemberChannelView(sessionId, false);
              window.__hubReleaseMemberRealTerminal(sessionId);
            }
            cached._codexBackstage?.setVisible(false); unloadGpuRenderer(cached);
            cached.container.remove();
          },
        };
      },
    },
  });
}

const isWebSplitTarget = id => typeof id === 'string' && (id.startsWith('web:') || id.startsWith('wrt:'));
function listWebSplitEntries() {
  const out = [];
  for (const t of (hubWebRoundtableUi?.state?.()?.tables || [])) {
    out.push({ id: 'wrt:' + t.id, title: '◎ 圆桌 · ' + (t.title || '新的圆桌'), kind: 'web-roundtable', status: t.busy ? 'running' : 'idle' });
  }
  for (const w of (hubWebSessionsUi?.state?.()?.items || [])) {
    if (w.customTitle === '命令行代问') continue;
    const suffix = w.displayTitle !== w.siteName ? ` (${w.siteName})` : '';
    out.push({ id: 'web:' + w.id, title: `🌐 ${w.displayTitle}${suffix}`, kind: 'web-session', status: w.status === 'running' ? 'running' : 'idle' });
  }
  return out;
}
function findWebSplitEntry(id) {
  if (!isWebSplitTarget(id)) return null;
  return listWebSplitEntries().find(x => x.id === id) || null;
}

sessionSplit = require('./session-split').createSessionSplit({
  document, window, primary: terminalPanelEl, buttons: document.getElementById('session-layout-buttons'),
  services: {
    primaryId: () => activeSessionId,
    sessions: () => [...sessions.values(), ...listWebSplitEntries()],
    session: id => isWebSplitTarget(id) ? findWebSplitEntry(id) : sessions.get(id),
    otherView: () => currentAppToolbarView(),
    selectPrimary: (id, opts) => {
      if (typeof id === 'string' && id.startsWith('web:')) return hubWebSessionsUi?.open(id.slice(4), { bypassSplit: true });
      if (typeof id === 'string' && id.startsWith('wrt:')) return hubWebRoundtableUi?.open({ tableId: id.slice(4) });
      return selectSession(id, opts);
    },
    focusPrimary: () => terminalPanelEl.querySelector('.floating-input-box')?.focus(),
    openStatus: id => isWebSplitTarget(id) ? Promise.resolve({ available: true }) : ipcRenderer.invoke('session:open-status', id),
    ensureOpen: id => isWebSplitTarget(id) ? Promise.resolve() : resumeDormantSession(id),
    createView: (id, host) => {
      if (typeof id === 'string' && id.startsWith('web:')) return hubWebSessionsUi.createSplitView(id.slice(4), host);
      if (typeof id === 'string' && id.startsWith('wrt:')) return hubWebRoundtableUi.createSplitView(id.slice(4), host);
      return createSecondarySessionView(id, host);
    },
    prepareBackstage: () => applyViewMode('card'),
    onBackstageExit: () => applyViewMode(currentView, { remember: false, skipPreviousCardCapture: true }),
    createBackstage(id, host) {
      const cached = terminalCache.get(id);
      const container = terminalPanelEl.querySelector('.terminal-container');
      if (!cached || !container) throw new Error('后台尚未准备好，请稍后重试');
      // Preserve the primary flex spacer so its composer stays at the bottom.
      const marker = document.createElement('div');
      marker.className = 'backstage-terminal-home';
      marker.style.cssText = 'flex:1;min-height:0;pointer-events:none';
      container.before(marker); host.append(container);
      let shown = null;
      return {
        sessionId: id,
        setVisible(visible) {
          if (shown === visible) return;
          shown = visible;
          cached._codexBackstage?.setVisible(visible);
          // The primary-only hide helper deliberately ignores a moved terminal.
          cached.container.style.display = visible ? 'block' : 'none';
          setBehindCardsPaused(cached.terminal, !visible, { refresh: false });
          if (visible) {
            loadGpuRenderer(cached);
            scheduleVisibleTerminalRecovery(id, cached, { pinBottom: false });
          } else unloadGpuRenderer(cached);
        },
        dispose() {
          marker.replaceWith(container);
          cached._codexBackstage?.setVisible(false);
          setBehindCardsPaused(cached.terminal, true);
          if (!BACKSTAGE_KEEPS_TERMINAL) { setCardHiddenTerminal(cached, true); unloadGpuRenderer(cached); }
        },
      };
    },
    sameIdentity: (a, b) => !!(a && b && ((a.codexSid && a.codexSid === b.codexSid) || (a.ccSessionId && a.ccSessionId === b.ccSessionId))),
    alert: message => showToast(message || '分屏操作失败，布局保持原样；可再试一次。', 'error'), // D44：分屏操作失败给不挡操作的报错提示，不弹模态
    onFocus: id => {
      ipcRenderer.send('focus-session', { sessionId: id });
      applyLowOverheadTerminals();
      completionNotificationToggle?.refreshTarget();
      if (id && !isWebSplitTarget(id) && !currentAppToolbarView()) {
        dockSessionControls(id);
        syncBackstageButton();
      }
      scheduleAppToolbarRefresh();
    },
    resize: () => {
      const cached = terminalCache.get(activeSessionId);
      if (cached) scheduleFitAndResizeTerminal(activeSessionId, cached);
      applyLowOverheadTerminals();   // 单屏 / 双屏切换都会走到这里
    },
  },
});

// --- Init ---
sessionImmersive = require('./session-immersive').createSessionImmersiveController({
  document, ipcRenderer,
  getSurface: getReadingSurface,
  getSessionId: getReadingIdentity,
  refit: () => { refitActiveTerminalFromPreview(); sessionSplit.secondary()?.resize(); },
  onError: message => showToast(`全屏切换失败：${message}`, 'error'),
});
// 上次存盘的会话记录 → 侧栏里的休眠会话（启动时逐条水合；从「最近删除」恢复的会话也走这里，Issue #89）。
// 返回 { session, healed }：healed 表示修正过历史遗留的错误模型字段。
function dormantSessionFromMeta(meta) {
  let healed = false;
  let resolvedModel = meta.currentModel || null;
  const safePersistedModel = sessionModelId(meta);
  if (safePersistedModel && (!resolvedModel || resolvedModel.id !== safePersistedModel)) {
    const option = modelOptionsFor(meta.kind || 'claude').find(item => item.id === safePersistedModel);
    resolvedModel = { id: safePersistedModel, displayName: option ? option.label : safePersistedModel };
    meta.currentModel = resolvedModel;
    healed = true;
  }
  const codeAgentModels = require('../core/codeagent-models');
  if (codeAgentModels.isCodeAgentSession(meta)) {
    // CodeAgent 不拿清单第一项顶（DS 号的会话会被标成 GLM，2026-10-18 用户反馈 v2.1.11）：上一轮实际模型，没有就占位。
    resolvedModel = codeAgentModels.dormantDisplayModel({ ...meta, currentModel: resolvedModel });
  } else if (!resolvedModel || !resolvedModel.id) {
    const opts = modelOptionsFor(meta.kind || 'claude');
    if (opts.length > 0) {
      resolvedModel = { id: opts[0].id, displayName: opts[0].label };
    }
  }
  const session = {
    id: meta.hubId,
    kind: meta.kind || 'claude',
    title: normalizeLegacyBranchSessionTitle(meta.title) || 'Claude', titleRevision: Number(meta.titleRevision) || 0,
    status: 'dormant',
    lastMessageTime: meta.lastMessageTime || Date.now(),
    lastOutputPreview: meta.lastOutputPreview || '',
    unreadCount: meta.unreadCount || 0,
    replyTier: meta.replyTier || null,
    replyTierAt: typeof meta.replyTierAt === 'number' ? meta.replyTierAt : null,
    replyEverPinned: !!meta.replyEverPinned,
    suspendedAt: meta.suspendedAt || null,
    suspendReason: meta.suspendReason || null,
    connectionIssue: meta.connectionIssue && typeof meta.connectionIssue === 'object'
      ? { ...meta.connectionIssue }
      : null,
    _connectionIssueAck: meta._connectionIssueAck && typeof meta._connectionIssueAck === 'object'
      ? { ...meta._connectionIssueAck }
      : null,
    createdAt: meta.lastMessageTime || Date.now(),
    cwd: meta.cwd || null,
    cwdFellBackFrom: meta.cwdFellBackFrom || null,
    memoryLinkWarning: meta.memoryLinkWarning || null,
    workspaceLabel: meta.workspaceLabel || null,
    pinned: !!meta.pinned,
    bottomed: !!meta.bottomed && !meta.pinned,
    ccSessionId: meta.ccSessionId || null,
    ...(meta.runtimeBackend === 'claude-stream-json' ? { nativeConfig: meta.nativeConfig } : {}),
    transcriptPath: meta.transcriptPath || null,
    meetingId: meta.meetingId || null,
    ...require('../core/session-model-pin').modelPinFields(meta),
    currentModel: resolvedModel,
    ...(typeof meta.codeagentModelPick === 'boolean' ? { codeagentModelPick: meta.codeagentModelPick } : {}),
    ...(meta.codeagentActualModel ? { codeagentActualModel: meta.codeagentActualModel } : {}),
    ...(meta.codeagentRequestedModel ? { codeagentRequestedModel: meta.codeagentRequestedModel } : {}),
    ...(meta.codeagentLaunchModel ? { codeagentLaunchModel: meta.codeagentLaunchModel } : {}),
    ...(meta.codeagentRouteModel ? { codeagentRouteModel: meta.codeagentRouteModel } : {}),
    ...(meta.codeagentForkSourceSessionId ? { codeagentForkSourceSessionId: meta.codeagentForkSourceSessionId } : {}),
    ...(meta.codeagentPrefixFork ? { codeagentPrefixFork: meta.codeagentPrefixFork } : {}),
    ...(meta.codeagentConfigDir ? { codeagentConfigDir: meta.codeagentConfigDir } : {}),
    ...(meta.codeagentRunMode ? { codeagentRunMode: meta.codeagentRunMode } : {}),
    ...(meta.codeagentRemote ? { codeagentRemote: meta.codeagentRemote } : {}),
    ...(meta.codeagentLiteFeature === true ? { codeagentLiteFeature: true } : {}),
    ...(meta.codeagentServeFallbackReason && meta.codeagentRunMode !== 'serve' ? { codeagentServeFallbackReason: meta.codeagentServeFallbackReason } : {}),
    ...(meta.codeagentMemberCard === true ? { codeagentMemberCard: true } : {}),
    ...(meta.memberMcpScope === 'full' ? { memberMcpScope: 'full' } : {}), ...(Array.isArray(meta.memberMcpRoots) && meta.memberMcpRoots.length ? { memberMcpRoots: meta.memberMcpRoots.slice(0, 8).map(String) } : {}),
    ...(meta.channelPrimary === 'structured' ? { channelPrimary: 'structured', channel: meta.channel || null, channelFence: meta.channelFence || null, ...(meta.channelManual === true ? { channelManual: true } : {}) } : {}),
    ...(meta.featureAgent ? { featureAgent: meta.featureAgent, featureAgentChoice: meta.featureAgentChoice || '' } : {}),
    ...(meta.codeagentPoolAccount ? { codeagentPoolAccount: meta.codeagentPoolAccount, codeagentPoolLabel: meta.codeagentPoolLabel || '' } : {}),
    ...(meta.companyRoute ? { companyRoute: meta.companyRoute } : {}),
    ...(meta.companyUpstream ? { companyUpstream: meta.companyUpstream } : {}),
    ...(meta.companyGatewayId ? { companyGatewayId: meta.companyGatewayId } : {}),
    ...require('../core/cli-api-profiles').metadata(meta),
    ...(meta.companyProxyAccount ? { companyProxyAccount: meta.companyProxyAccount, companyProxyLabel: meta.companyProxyLabel || '' } : {}),
    effort: meta.effort || null,
    contextPct: typeof meta.contextPct === 'number' ? meta.contextPct : null,
    contextUsed: typeof meta.contextUsed === 'number' ? meta.contextUsed : null,
    sessionUsage: meta.sessionUsage || null,
    contextMax: typeof meta.contextMax === 'number' ? meta.contextMax : null,
    ...(meta.contextWindowOverride ? { contextWindowOverride: meta.contextWindowOverride } : {}),
    contextEffectiveMax: typeof meta.contextEffectiveMax === 'number' ? meta.contextEffectiveMax : null,
    contextEffectiveObservedAt: typeof meta.contextEffectiveObservedAt === 'number'
      ? meta.contextEffectiveObservedAt
      : null,
    runStartedAt: null,
    lastCompletedAt: typeof meta.lastCompletedAt === 'number' ? meta.lastCompletedAt : null,
    lastRunStartedAt: typeof meta.lastRunStartedAt === 'number' ? meta.lastRunStartedAt : null,
    lastRunDurationMs: typeof meta.lastRunDurationMs === 'number' ? meta.lastRunDurationMs : null,
    recentArtifacts: Array.isArray(meta.recentArtifacts) ? meta.recentArtifacts.slice(-8) : [],
    userRenamed: !!meta.userRenamed,
    autoTitleGenerated: !meta.branchAutoTitlePending
      && (!!meta.autoTitleGenerated || isStableSessionTitle(meta.title, meta.kind)),
    branchSourceSessionId: meta.branchSourceSessionId || null,
    branchIndex: Number.isInteger(Number(meta.branchIndex)) && Number(meta.branchIndex) > 0
      ? Number(meta.branchIndex)
      : null,
    branchAutoTitlePending: !!meta.branchAutoTitlePending,
    // T10: preserve resume-meta for precise resume (codex/gemini)
    codexSid: meta.codexSid || null,
    acpSid:meta.acpSid || null,acpProfileId:meta.acpProfileId || null,acpCapabilities:meta.acpCapabilities || null,
    runtimeBackend: meta.runtimeBackend || null,
    nativeRuntime: require('../core/native-agent-runtime.js').persistNativeRuntime(meta),
    codexApprovalPolicy: meta.codexApprovalPolicy || null,
    codexSandbox: meta.codexSandbox || null,
    codexSessionsRoot: meta.codexSessionsRoot || null,
    codexAllowMtimeFallback: !!meta.codexAllowMtimeFallback,
    codexProfile: meta.codexProfile || null,
    ...claudeSessionAccountMeta(meta),
    codexProfileLabel: meta.codexProfileLabel || null,
    codexAccountPinned: meta.codexAccountPinned === true,
    codexAutoSwitch: meta.codexAutoSwitch === true,
    codexAuthGeneration: meta.codexAuthGeneration || 0,
    mcpProfile: meta.mcpProfile || null,
    permissionMode: meta.permissionMode || null,
    fastMode: typeof meta.fastMode === 'boolean' ? meta.fastMode : null,
    codexSpeedTier: meta.codexSpeedTier || null,
    ...(meta.taskMode && require('../core/task-mode').modeFor(meta) ? { taskMode: meta.taskMode } : {}),
    ...(['none', 'all'].includes(meta.codeagentTools) ? { codeagentTools: meta.codeagentTools } : {}),
    geminiChatId: meta.geminiChatId || null,
    geminiProjectHash: meta.geminiProjectHash || null,
    geminiProjectRoot: meta.geminiProjectRoot || null,
    antigravityProfile: meta.antigravityProfile || undefined,
    antigravityProfileLabel: meta.antigravityProfileLabel || undefined,
    kimiSid: meta.kimiSid || null,
    kimiSessionDir: meta.kimiSessionDir || null,
    purpose: meta.purpose || null,
    ...(meta.visitorAccess ? { visitorAccess: meta.visitorAccess } : {}),
    ...(meta.meetingId && meta.groupChatMember === true ? { groupChatMember: true } : {}),
    ...(meta.cardRunMode === 'card' ? { cardRunMode: 'card', ...(meta.cardScope ? { cardScope: meta.cardScope } : {}), ...(meta.cardFallback === true ? { cardFallback: true } : {}) } : {}),
    researchSessionId: meta.researchSessionId || null,
    hiddenFromSidebar: !!meta.hiddenFromSidebar,
    completionNotificationEnabled: meta.completionNotificationEnabled === true,
  };
  return { session, healed };
}

(async () => {
  traceRendererStartup('init ipc start');
  const withBootTimeout = (promise, ms = 600) => Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise(resolve => { const t = setTimeout(() => resolve(null), ms); t.unref?.(); }),
  ]);
  // 启动各步互不牵连：一步出错只记日志、跳过这一步，后面的侧栏、就绪信号和点击回放照常执行。
  const bootStep = (name, fn) => {
    try { return fn(); }
    catch (error) { console.error(`[boot] ${name} 出错，已跳过：`, error); return undefined; }
  };
  let usageCacheTimedOut = false;
  const usageCachePromise = ipcRenderer.invoke('get-usage-cache').then(
    cached => ({ ok: true, cached }),
    () => ({ ok: false, cached: null }),
  );
  const [liveRows, persisted, dormantMeetings, , , , usageBoot] = await Promise.all([
    ipcRenderer.invoke('get-sessions').catch(() => []),
    ipcRenderer.invoke('get-dormant-sessions').catch(() => null),
    ipcRenderer.invoke('get-dormant-meetings').catch(() => null),
    withBootTimeout(initialSidebarFoldersReady, 600),
    withBootTimeout(initialSidebarArchiveReady, 600),
    withBootTimeout(bootStep('auto-sources', () => sessionListRenderer.whenAutoSourcesReady?.()), 600),
    Promise.race([
      usageCachePromise,
      new Promise(resolve => { const t = setTimeout(() => { usageCacheTimedOut = true; resolve(null); }, 600); t.unref?.(); }),
    ]),
    withBootTimeout(
      Promise.resolve(initialTeammatesReady).then(ok => (ok && document.getElementById('btn-teammates')?.dataset?.teammatesActive !== '0' ? sidebarFoldersController.waitForFolder?.('团队', 450) : null)),
      650,
    ),
  ]);
  const existing = (Array.isArray(liveRows) ? liveRows : []).filter(s => s?.id);
  traceRendererStartup(`init ipc done existing=${existing.length} persisted=${persisted && Array.isArray(persisted.sessions) ? persisted.sessions.length : 0} meetings=${Array.isArray(dormantMeetings) ? dormantMeetings.length : 0}`);

  let migratedLegacyBranchTitles = 0;
  let healedUnsafeSessionModels = 0;
  for (const s of existing) {
    try {
      const migrated = migrateLegacyBranchSessionMeta(s);
      if (migrated !== s) migratedLegacyBranchTitles += 1;
      const current = nativeSessionBootstrap.merge(migrated, sessions.get(migrated.id));
      if (current) sessions.set(migrated.id, current);
    } catch (error) {
      console.error('[boot] 一个运行中的会话按主进程原样显示：', String(s.id).slice(0, 8), error);
      if (!sessions.has(s.id)) sessions.set(s.id, s);
    }
  }

  // run 自己逐条隔离；外层只防意外，出错时门闩不打开，不会把不全的列表存回去。
  bootStep('restore-sessions', () => dormantHydration.run(persisted?.sessions, {
    skip: meta => sessions.has(meta.hubId) || nativeSessionBootstrap.removed(meta.hubId),
    hydrate: meta => {
      dormantRows.assertSessionRow(meta);
      const migratedMeta = migrateLegacyBranchSessionMeta(meta);
      if (migratedMeta !== meta) {
        Object.assign(meta, migratedMeta);
        migratedLegacyBranchTitles += 1;
      }
      // 2026-05-05 dormant 加载 fallback：state.json 里历史 dormant session 的
      // currentModel 大量为 null（main.js:2694 RESUME_META_FIELDS 字段名拼错导致
      // 一旦写入 null 就永久污染，已在同次提交修）。这里给老污染数据按 kind 推断
      // 一个合理默认（model-options.js 清单首项），避免唤醒时 spawn 用最离谱的默认。
      return dormantSessionFromMeta(meta);
    },
    repair: meta => dormantSessionFromMeta(dormantRows.repairSessionRow(meta, sessionModelId)),
    add: (id, hydrated) => {
      if (hydrated.healed) healedUnsafeSessionModels += 1;
      sessions.set(id, hydrated.session);
    },
  }));

  bootStep('session-updates', () => nativeSessionBootstrap.finish());
  if (migratedLegacyBranchTitles > 0 || healedUnsafeSessionModels > 0) {
    if (migratedLegacyBranchTitles > 0) {
      console.info(`[session-title] migrated ${migratedLegacyBranchTitles} legacy branch title(s)`);
    }
    if (healedUnsafeSessionModels > 0) {
      console.info(`[session-model] healed ${healedUnsafeSessionModels} unsafe persisted model value(s)`);
    }
    schedulePersist();
  }

  bootStep('restore-meetings', () => dormantMeetingHydration.run(dormantMeetings, {
    hydrate: dormantRows.meetingFromRow,
    repair: dormantRows.repairMeetingRow,
    add: (id, restored) => { meetings[id] = restored.session; },
  }));
  bootStep('preload-meeting-room', () => maybePreloadMeetingRoom());

  // 界面重新载入后接回在跑、未读和等待状态（core/renderer-reload-restore.js）：这些标记只在界面里，
  // 卡死自救或崩溃恢复重载后会全部丢失（2026-11-20 生产两次重载各丢 4 个会话的运行状态）。
  bootStep('reload-restore', () => {
    const reloadRestore = require('../core/renderer-reload-restore');
    const persistedById = new Map((persisted && Array.isArray(persisted.sessions) ? persisted.sessions : []).filter(meta => meta?.hubId).map(meta => [meta.hubId, meta]));
    let restoredTurns = 0, restoredAttention = 0;
    for (const s of existing) bootStep(`reload-restore ${String(s.id).slice(0, 8)}`, () => {
      const live = sessions.get(s.id);
      if (!live) return;
      if (reloadRestore.restorePersistedAttention(live, persistedById.get(s.id))) restoredAttention += 1;
      const observation = isNativeSession(live) ? null : reloadRestore.liveTurnObservation(live);
      delete live.liveTurn; // 只在这一刻用；之后的状态以 hook / transcript 为准。
      if (!observation) return;
      live._agentWorking = 'hook';
      live._runSource = 'semantic';
      live._lastOutputTs = Date.now();
      if (!live.runStartedAt) live.runStartedAt = observation.startedAt;
      if (observeSessionRuntime(live, observation).applied) restoredTurns += 1;
    });
    if (restoredTurns || restoredAttention) console.info(`[reload-restore] running=${restoredTurns} attention=${restoredAttention}`);
  });

  bootStep('collapse-duplicates', () => {
    const collapsedNativeSessions = collapseDormantNativeDuplicates(sessions);
    if (!collapsedNativeSessions.length) return;
    console.info(`[resume] consolidated ${collapsedNativeSessions.length} duplicate dormant transcript shell(s)`);
    schedulePersist();
  });

  traceRendererStartup('renderSessionList start');
  // Existing unread sessions belong to a previous app lifetime. Prime them as
  // the baseline so boot never replays a wall of stale desktop notifications.
  bootStep('prime-unread', () => sessionReadyNotifier.prime());
  bootStep('prime-approvals', () => approvalChime.prime());
  const showUsage = res => bootStep('account-usage', () => {
    if (res.ok) accountUsageController.applyUsageCache(res.cached);
    else renderAccountUsage();
  });
  if (usageBoot) {
    showUsage(usageBoot);
    traceRendererStartup('usage cache loaded');
  } else if (usageCacheTimedOut) {
    usageCachePromise.then((res) => {
      showUsage(res);
      bootStep('home-refresh', () => homeWorkbench?.render());
      traceRendererStartup('usage cache loaded (late)');
    });
  }
  initialSidebarBootDone = true;
  bootStep('render-sidebar', () => renderSessionList());
  bootStep('render-home', () => homeWorkbench?.render());
  traceRendererStartup('renderSessionList done');
  ipcRenderer.send('renderer-sidebar-ready');
  traceRendererStartup('renderer-sidebar-ready sent');
  bootStep('status-strip', () => {
    refreshSystemResourceUsage();
    // L6：状态条资源与出口信息的周期刷新；正常模式就是原来的 5 秒 / 15 秒，低开销模式放慢 4 倍。
    const resourceTicker = lowOverheadUi.createAdaptiveInterval(refreshSystemResourceUsage, 5000, () => lowOverheadStore.get());
    // 出口检查只为底栏网络状态点的「出口异常」提醒服务（不再显示路由行和延时），60 秒一次足够（2026-11-27 底栏 B 版）。
    const proxyTicker = lowOverheadUi.createAdaptiveInterval(refreshHubProxyInfo, 60000, () => lowOverheadStore.get());
    resourceTicker.start();
    refreshHubProxyInfo();
    proxyTicker.start();
    lowOverheadStore.onChange(() => { resourceTicker.reset(); proxyTicker.reset(); });
  });
  ipcRenderer.invoke('get-hub-config-raw').then((cfg) => {
    if (!cfg) return;
    _deepseekAutoTitleEnabled = !!cfg.deepseekApiKey;
    providerModes.codex = cfg.codexBackend === 'api' ? 'api' : 'subscription';
    setCodexProfileForm(cfg.codexSubscriptionProfiles, cfg.codexSubscriptionProfile);
    turnCardRenderer.setCodeFoldThreshold(cfg.uiCodeFoldThreshold);
    traceRendererStartup('hub config loaded');
  }).catch(() => {});
  // 启动兜底默认。必须 remember:false —— 此刻可能已恢复上次的 active 会话，
  // 写记忆会把它自己记住的卡片视图抹掉。
  bootStep('default-view', () => applyViewMode('pty', { remember: false }));
  // 普通启动从工作台进入。初始化期间若用户已经亲手切到别处，不用默认值抢回焦点；
  // 显式的「重启并继续任务」随后仍可恢复原视图。
  let launcherOpenBeforeHome = false, startupOnHome = false;
  bootStep('go-home', () => {
    const startupView = currentAppToolbarView();
    launcherOpenBeforeHome = !!menuEl && menuEl.style.display !== 'none';
    startupOnHome = sessionOpenIntent === 0 && !activeMeetingId && (!startupView || startupView === '主页');
    const launcherFocus = launcherOpenBeforeHome && menuEl.contains(document.activeElement) ? document.activeElement : null;
    if (startupOnHome) escapeToHome();
    // 界面刚出来就按 Ctrl+N 或点会话栏的新建：启动窗口是用户自己打开的，回主页时别把它一起收掉（收掉就像点了没反应）。
    if (startupOnHome && launcherOpenBeforeHome) { menuEl.style.display = 'flex'; launcherFocus?.focus({ preventScroll: true }); }
  });
  // 界面进程崩溃或卡死被救援后由主进程自动重新载入（core/renderer-crash-recovery.js）：取一次恢复载荷，
  // 回到出事时打开的群 / 会话；同一个群 10 分钟内第 2 次出事不打开，回主页并说明是哪个群（负责人 #1362）。
  // 放在启动默认视图（applyViewMode('pty')、回主页）之后：恢复走 selectMeeting / selectSession，沿用会话原来的视图（m16 审查 P1-1/P1-2）。
  void ipcRenderer.invoke('hub:crash-recovery-take').then(async payload => {
    if (!payload) return;
    const want = payload.restore && !payload.restore.blocked ? payload.restore : null;
    const has = (kind, id) => (kind === 'meeting' ? Object.hasOwn(meetings, id) : sessions.has(id));
    // 群和会话列表是开机后异步加载的：最多等 15 秒
    for (let i = 0; i < 60 && want && !has(want.meetingId ? 'meeting' : 'session', want.meetingId || want.sessionId); i++) await new Promise(r => setTimeout(r, 250));
    const notice = require('../core/crash-restore-plan').recoveryNotice(payload, { exists: has,
      nameOf: (kind, id) => (kind === 'meeting' ? (Object.hasOwn(meetings, id) && meetings[id]?.title) || '' : sessions.get(id)?.title || '') });
    if (!notice) return;
    try {
      if (notice.open?.meetingId) { escapeToHome(); await selectMeeting(notice.open.meetingId); }
      else if (notice.open?.sessionId) await selectSession(notice.open.sessionId);
    } catch (error) { console.warn('[crash-restore] 恢复原来的页面失败:', error && error.message); }
    showToast(notice.text, notice.tone);
  }).catch(() => {});
  // 启动早期在骨架按钮上的点击（renderer/early-click-boot.js 接住、显示「准备中…」）：放在上面「回到主页」之后补点——
  // 回主页会收起所有弹层，补点早于它的话启动中心刚打开就被收掉（CPU 限速 6 倍实测）。
  // 用户已切去会话、群聊、别的页面，或启动中心已经开着：这一下已过时，只恢复按钮、不补点。
  try {
    const earlyClicks = window.__hubEarlyClicks;
    if (earlyClicks) {
      if (startupOnHome && !launcherOpenBeforeHome && !activeSessionId) earlyClicks.drain();
      else earlyClicks.cancel();
    }
  } catch (error) { console.warn('[early-click] settle failed:', error && error.message); }
  try { await restartController.restore(); }
  catch (error) { console.error('[boot] 重启后恢复任务出错：', error); }
})();

// Persist on relevant changes — listen at renderer-level for mutations that
// touch persistable fields. Debounced.
// session-updated 的保存在它自己的处理里按「落盘字段真变了」判断（见上面的 session-updated 与 sessionUpdateGate）。
for (const ch of ['session-created', 'session-closed', 'session-suspended', 'meeting-created', 'meeting-updated', 'meeting-closed']) {
  ipcRenderer.on(ch, () => schedulePersist());
}

// --- Meeting Room IPC events ---
const _groupChatWorkingExpiryTimers = new Map();

function _acceptSidebarGroupChatEvent(payload, options = {}) {
  const decision = acceptGroupChatEvent(payload || {}, { consumer: 'sidebar', ...options });
  return decision.accepted;
}

function _setGroupChatMemberWorking(session, working, now = Date.now(), runtimeOptions = {}) {
  if (isNativeSession(session)) return false;
  if (!session) return false;
  const sid = String(session.id || '');
  const oldTimer = _groupChatWorkingExpiryTimers.get(sid);
  if (oldTimer) clearTimeout(oldTimer);
  _groupChatWorkingExpiryTimers.delete(sid);

  const wasRunning = isGroupChatMemberRunning(session, now);
  if (!working) {
    session.gcWorking = false;
    session._gcWorkingLastTs = null;
    const truth = getSessionRuntimeTruth(session, { now });
    if (String(truth.source || '').startsWith('groupchat-') && truth.state !== RUNTIME_FAILED) {
      observeSessionRuntime(session, {
        state: RUNTIME_COMPLETED,
        source: 'groupchat-watcher-complete',
        confidence: CONFIDENCE_STRONG,
        observedAt: now,
        completedAt: now,
        startedAt: truth.startedAt || 0,
        turnId: truth.turnId || runtimeOptions.turnId || null,
      });
    }
    return wasRunning !== isGroupChatMemberRunning(session, now);
  }

  session.gcWorking = true;
  session._gcWorkingLastTs = now;
  const currentTruth = getSessionRuntimeTruth(session, { now });
  const currentActive = currentTruth.state === RUNTIME_STARTING || currentTruth.state === RUNTIME_RUNNING;
  observeSessionRuntime(session, {
    state: RUNTIME_RUNNING,
    source: 'groupchat-watcher-heartbeat',
    confidence: CONFIDENCE_SEMANTIC,
    observedAt: now,
    startedAt: currentActive ? (currentTruth.startedAt || session.runStartedAt || now) : now,
    expiresAt: now + GC_WORKING_FRESH_MS + 50,
    turnId: runtimeOptions.turnId || null,
  });
  const heartbeatTs = now;
  const timer = setTimeout(() => {
    _groupChatWorkingExpiryTimers.delete(sid);
    if (!session.gcWorking || session._gcWorkingLastTs !== heartbeatTs) return;
    const beforeExpiry = isGroupChatMemberRunning(session, heartbeatTs);
    session.gcWorking = false;
    session._gcWorkingLastTs = null;
    const truth = getSessionRuntimeTruth(session, { now: Date.now() });
    if (String(truth.source || '').startsWith('groupchat-')) {
      observeSessionRuntime(session, {
        state: RUNTIME_UNKNOWN,
        source: 'groupchat-watcher-expired',
        confidence: CONFIDENCE_INFERRED,
        observedAt: Date.now(),
        reason: 'missing-groupchat-terminal-event',
      });
    }
    if (beforeExpiry !== isGroupChatMemberRunning(session, Date.now())) {
      scheduleSessionListRender();
    }
  }, GC_WORKING_FRESH_MS + 50);
  _groupChatWorkingExpiryTimers.set(sid, timer);
  return wasRunning !== isGroupChatMemberRunning(session, now);
}

ipcRenderer.on('meeting-created', (_e, { meeting }) => {
  meetings[meeting.id] = meeting;
  if (activeMeetingId === meeting.id && typeof MeetingRoom !== 'undefined') {
    MeetingRoom.updateMeetingData(meeting.id, meeting);
  }
  maybePreloadMeetingRoom();
  // 2026-05-05 maintainer：新 AI 群聊默认折叠（白名单未命中=折叠）。折叠态侧边栏已显示 3 个迷你
  //   slot 头像跳转按钮，用户能直接点头像进 sub session，不必展开看 slot 列表。
  renderSessionList();
});

ipcRenderer.on('meeting-updated', (_e, { meeting }) => {
  // Unread attention belongs to this window. Backend metadata updates (including
  // the reply's completion timestamp) must not acknowledge unread answers.
  const previous = meetings[meeting.id];
  meeting = require('../core/title-metadata').preserveTitleMetadata(meeting, previous);
  meetingUnread.preserveMeetingAttention(previous, meeting);
  meetings[meeting.id] = meeting;
  if (meeting.id === activeMeetingId) completionNotificationToggle.refreshTarget();
  if (typeof MeetingRoom !== 'undefined') {
    MeetingRoom.updateMeetingData(meeting.id, meeting);
  } else maybePreloadMeetingRoom();
  scheduleSessionListRender();
});

// 调度器在 prompt 真正发出后立刻公布本轮目标。先据此点亮目标成员，避免等到
// 第一段 streaming 心跳才显示运行中；没被点名的成员同时清掉上一轮残留。
// 本轮已经答完 / 失败 / 停止的成员（按群 + 轮记）：同一轮后面再收到本轮目标时不把它们重新点亮成运行中。
const _gcSettledSidsByRun = new Map();
function _gcRunKey(payload) { return `${payload.meetingId}|${payload.runId || payload.turnNum || ''}`; }
function _gcMarkSidSettled(payload, sid) {
  const key = _gcRunKey(payload);
  if (!_gcSettledSidsByRun.has(key)) {
    _gcSettledSidsByRun.set(key, new Set());
    if (_gcSettledSidsByRun.size > 64) _gcSettledSidsByRun.delete(_gcSettledSidsByRun.keys().next().value);
  }
  _gcSettledSidsByRun.get(key).add(String(sid));
}
ipcRenderer.on('groupchat-turn-targets', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload, { allowRunReplacement: true })) return;
  const { meetingId, turnNum, sids } = payload;
  if (!meetingId || !Array.isArray(sids)) return;
  const meeting = meetings[meetingId];
  const settledSids = _gcSettledSidsByRun.get(_gcRunKey(payload)) || new Set();
  const targetSids = new Set(sids.map(String));
  const memberSids = new Set([
    ...((meeting && meeting.subSessions) || []).map(String),
    ...targetSids,
  ]);
  let dirty = false;
  for (const sid of memberSids) {
    if (targetSids.has(sid) && settledSids.has(sid)) continue;
    const sub = sessions.get(sid);
    if (sub) dirty = _setGroupChatMemberWorking(sub, targetSids.has(sid), Date.now(), { turnId: turnNum != null ? String(turnNum) : null }) || dirty;
  }
  if (dirty) scheduleSessionListRender();
});

ipcRenderer.on('groupchat-attempt-changed', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload, {
    allowRunReplacement: payload.status === 'prepared' || payload.status === 'submitting',
  })) return;
  const { sid, status, providerTurnId, turnNum, failure, updatedAt } = payload;
  if (!sid) return;
  const session = sessions.get(sid);
  if (!session) return;
  const active = ['prepared', 'submitting', 'accepted', 'running', 'awaiting_binding', 'awaiting_final_text', 'recovering'].includes(status);
  const changed = _setGroupChatMemberWorking(session, active, Number(updatedAt) || Date.now(), {
    turnId: providerTurnId || (turnNum != null ? String(turnNum) : null),
  });
  if (status === 'failed' && failure) {
    observeSessionRuntime(session, {
      state: RUNTIME_FAILED,
      source: `groupchat-${failure.code || 'provider-error'}`,
      confidence: CONFIDENCE_AUTHORITATIVE,
      observedAt: Number(updatedAt) || Date.now(),
      turnId: providerTurnId || null,
      reason: failure.code || 'provider_error',
      evidence: failure.summary || failure.detail || null,
    });
  }
  if (changed || status === 'failed') scheduleSessionListRender();
});

// Unread survives round changes and room selection. Only a visible member's
// latest answer or an explicit read action acknowledges that member.
ipcRenderer.on('groupchat-partial-update', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload)) return;
  const { meetingId, turnNum, sid, status } = payload;
  if (!meetingId || !sid) return;
  // 2026-07-21 maintainer [修状态灯]：群聊成员的"运行中"权威信号取 dispatcher 的 watcher
  //   生命周期（streaming=未结算，终态=已结算），不依赖子会话自己的 hook/transcript
  //   running 管线——避免管线未绑定时 AI 明明在跑、状态灯却常绿。
  const sub = sessions.get(sid);
  if (sub) {
    const nextWorking = status === 'streaming' || status === 'thinking' || status === 'soft_alert';
    if (['completed', 'manual_extracted', 'errored', 'interrupted', 'superseded', 'absent'].includes(status)) _gcMarkSidSettled(payload, sid);
    if (_setGroupChatMemberWorking(sub, nextWorking, Date.now(), { turnId: turnNum != null ? String(turnNum) : null })) scheduleSessionListRender();
  }
  if (status !== 'completed' && status !== 'manual_extracted') return;
  const meeting = meetings[meetingId];
  if (!meeting) return;
  const overlay = document.getElementById('msg-overlay');
  const seenByUser = activeSessionId === sid && document.hasFocus() && !document.hidden
    && (currentView === 'pty' || (overlay && _isCardOverlayAtBottom(overlay)));
  meetingUnread.recordMeetingAnswer(meeting, payload, { seenByUser });
  scheduleSessionListRender();
});

// 2026-05-05 maintainer 修3：AI 群聊 turn-complete IPC → 触发侧栏排序刷新（最新答完的 AI 群聊靠前）。
//   2026-05-31 maintainer：旧版在这里 unreadCount++ 作"轮粒度未读"，已被 partial-update 聚合的"本轮已答 AI 数"取代。
//   同 IPC 在 meeting-room.js 里也有监听器（cache 同步 + DOM 重渲），与本监听器职责正交。
ipcRenderer.on('groupchat-turn-complete', (_event, payload = {}) => {
  if (!_acceptSidebarGroupChatEvent(payload)) return;
  const { meetingId, turnNum, completedAt } = payload;
  if (!meetingId) return;
  const meeting = meetings[meetingId];
  if (!meeting) return;
  if (window.WorkspaceController) void window.WorkspaceController.maybePromptMeetingArchive(meetingId);
  const answerAt = normalizeEventTime(completedAt, Date.now());
  meeting.lastCompletedAt = Math.max(Number(meeting.lastCompletedAt) || 0, answerAt);
  meeting.lastMessageTime = meeting.lastCompletedAt;
  ipcRenderer.send('update-meeting', {
    meetingId,
    fields: { lastMessageTime: meeting.lastMessageTime, lastCompletedAt: meeting.lastCompletedAt },
  });
  // 2026-07-21 maintainer [修状态灯]：轮次收尾兜底清 gcWorking（覆盖 superseded 等
  //   不经 partial-update 终态的路径，防止状态灯卡在黄灯）。
  for (const sid of meeting.subSessions || []) {
    const s = sessions.get(sid);
    if (s) _setGroupChatMemberWorking(s, false, answerAt, { turnId: turnNum != null ? String(turnNum) : null });
  }
  scheduleSessionListRender();
  schedulePersist();
});

// 群聊关掉 / 删掉后收界面：外层选中或群聊面板正显示着它，就清选中、收面板、回主页（renderer/groupchat-close.js leaveMeetingView，负责人 #1153 第 1 项）。
function leaveMeetingView(meetingId) {
  const room = typeof MeetingRoom !== 'undefined' ? MeetingRoom : null;
  return require('./groupchat-close').leaveMeetingView(meetingId, {
    outerActiveId: activeMeetingId, roomActiveId: room?.getActiveMeetingId?.() || null,
    clearOuter: () => { activeMeetingId = null; }, closePanel: () => room?.closeMeetingPanel(), goHome: returnHomeAfterActiveClosed });
}
// 群聊顶栏 ✕ 全部成员都休眠了、右键删除群聊成功：同一套界面收尾（清外层选中、收起面板、回主页、重画侧栏）（复核 0f43577fe P0-2）。
window.__closeMeetingToHome = meetingId => {
  leaveMeetingView(meetingId);
  renderSessionList();
};
ipcRenderer.on('meeting-closed', (_e, { meetingId }) => {
  dropPreviewContext(`meeting:${meetingId}`);
  // 删群时主进程已把成员登记为已删除并删掉记录；在线成员靠各自的 session-closed 收尾，
  // 休眠（含正在唤醒）的成员没有进程可关，这里一并从列表移除，唤醒被拒时按「已删除」静默结束。
  // 成员清单取并集：群记录里的 subSessions + 本地标着属于这个群的休眠会话（防群记录先被删掉时漏掉）。
  const dormantMembers = new Set(meetings[meetingId]?.subSessions || []);
  for (const [sid, s] of sessions) if (s?.meetingId === meetingId) dormantMembers.add(sid);
  for (const sid of dormantMembers) {
    if (sessions.get(sid)?.status !== 'dormant') continue;
    // 先摘草稿控制器，免得收尾清草稿时又往已删会话存一份草稿。
    composerDraftDebouncer.cancel(sid);
    nativeDraftControllers.delete(sid);
    // 其余和在线会话关掉时同一套收尾：卡片 / 分屏 / 草稿 / 终端缓存，正打开着就回主页。
    releaseClosedSessionView(sid);
    finishClosedSession(sid);
  }
  delete meetings[meetingId];
  // 原来直接引用 session-list-renderer 模块里的私有集合，这里每次都抛 ReferenceError，下面的关主区、重绘侧栏都没执行。
  sessionListRenderer.forgetMeeting(meetingId);
  if (typeof MeetingRoom !== 'undefined') MeetingRoom.forgetMeeting?.(meetingId);
  leaveMeetingView(meetingId);
  renderSessionList();
});

if (process && process.env && process.env.CLAUDE_HUB_E2E === '1') {
  const provideTerminalLinksForE2E = (sessionId, lineNumber) => new Promise((resolve) => {
    const cached = terminalCache.get(sessionId);
    const provider = cached && cached._localPathLinkProvider;
    if (!provider || typeof provider.provideLinks !== 'function') { resolve([]); return; }
    provider.provideLinks(lineNumber, links => resolve(Array.isArray(links) ? links : []));
  });
  // renderer block. Merge instead of replacing the namespace, otherwise a
  // perfectly working module (for example global session search) disappears
  // only in tests and makes the real UI impossible to drive end-to-end.
  window.__hubE2E = {
    ...(window.__hubE2E || {}),
    selectMeeting: (meetingId, opts) => selectMeeting(meetingId, opts),
    selectSession: (sessionId, opts) => selectSession(sessionId, opts),
    getActiveMeetingId: () => activeMeetingId,
    getMeeting: (meetingId) => meetings[meetingId] || null,
    terminalCacheStats: () => ({
      size: terminalCache.size,
      ids: [...terminalCache.keys()],
      max: null,
      policy: TERMINAL_CACHE_POLICY,
      opened: [...terminalCache.values()].filter(item => item.opened).length,
      rendererSurfaces: [...terminalCache.values()].filter(item => !!item._rendererAddon).length,
      surfaceIds: [...terminalCache].filter(([, item]) => !!item._rendererAddon).map(([id]) => id),
      activeSessionId,
      rendererModes: [...terminalCache.values()].reduce((acc, item) => {
        const mode = item._rendererMode || 'suspended';
        acc[mode] = (acc[mode] || 0) + 1;
        return acc;
      }, {}),
    }),
    // Snapshot recovery still needs direct coverage even though production no
    // longer evicts live sessions by count. This hook exists only in isolated
    // CLAUDE_HUB_E2E renderers and cannot affect the production Hub.
    disposeTerminal: (sessionId) => disposeCachedTerminal(sessionId),
    terminalBufferText: (sessionId, maxLines = 120) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal || !cached.terminal.buffer) return '';
      const buffer = cached.terminal.buffer.active;
      const end = Math.min(buffer.length, buffer.baseY + buffer.cursorY + 1);
      const start = Math.max(0, end - Math.max(1, Number(maxLines) || 120));
      const lines = [];
      for (let index = start; index < end; index += 1) {
        const line = buffer.getLine(index);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join('\n');
    },
    terminalFindLine: (sessionId, needle) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return 0;
      const buffer = cached.terminal.buffer.active;
      for (let index = 0; index < buffer.length; index += 1) {
        const text = buffer.getLine(index)?.translateToString(true) || '';
        if (text.includes(String(needle || ''))) return index + 1;
      }
      return 0;
    },
    terminalFindLastLine: (sessionId, needle) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return 0;
      const buffer = cached.terminal.buffer.active;
      for (let index = buffer.length - 1; index >= 0; index -= 1) {
        const text = buffer.getLine(index)?.translateToString(true) || '';
        if (text.includes(String(needle || ''))) return index + 1;
      }
      return 0;
    },
    terminalLinks: async (sessionId, lineNumber) => {
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      return links.map(link => ({ text: link.text, range: link.range }));
    },
    activateTerminalLink: async (sessionId, lineNumber, linkIndex = 0) => {
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      const link = links[linkIndex];
      if (!link) return null;
      await link.activate({ button: 0, clientX: 0, clientY: 0 });
      return { text: link.text, range: link.range };
    },
    terminalLinkGeometry: async (sessionId, lineNumber, linkIndex = 0) => {
      const cached = terminalCache.get(sessionId);
      if (!cached || !cached.terminal) return null;
      const links = await provideTerminalLinksForE2E(sessionId, lineNumber);
      const link = links[linkIndex];
      const screen = cached.container.querySelector('.xterm-screen');
      const dimensions = cached.terminal._core?._renderService?.dimensions?.css?.cell;
      if (!link || !screen || !dimensions) return null;
      const rect = screen.getBoundingClientRect();
      const buffer = cached.terminal.buffer.active;
      let viewportY = buffer.viewportY;
      let row = link.range.start.y - 1 - viewportY;
      if (row < 0 || row >= cached.terminal.rows) {
        try { cached.terminal.scrollToLine(link.range.start.y - 1); } catch {}
        viewportY = buffer.viewportY;
        row = link.range.start.y - 1 - viewportY;
      }
      return {
        text: link.text,
        range: link.range,
        viewportY,
        row,
        x: rect.left + (((link.range.start.x + link.range.end.x) / 2) - 0.5) * dimensions.width,
        y: rect.top + (row + 0.5) * dimensions.height,
      };
    },
    terminalLinkActivationStats: (sessionId) => {
      const provider = terminalCache.get(sessionId)?._localPathLinkProvider;
      return provider && typeof provider.getActivationStats === 'function'
        ? provider.getActivationStats()
        : null;
    },
    previewWorkbench: {
      state: key => previewPanel.getPreviewState(key),
      watchStats: () => previewPanel.getFileWatchStats(),
      findState: () => previewPanel.getPreviewFindState(),
    },
    clipboard: {
      copyText: text => clipboardController.copyText(text, { source: 'e2e' }),
      feedbackText: () => document.getElementById('hub-copy-feedback')?.innerText || '',
    },
    desktopNotifications: {
      state: () => sessionReadyNotifier.getState(),
      scan: () => sessionReadyNotifier.scan(),
    },
    approvalChime: {
      state: () => approvalChime.getState(),
      scan: () => approvalChime.scan(),
    },
    cardLiveRefresh: {
      noteOutput: sessionId => noteCardTerminalOutput(sessionId),
      dispose: sessionId => clearCardLiveRefreshState(sessionId),
      state: sessionId => {
        const reload = window._cardReloadState && window._cardReloadState.get(sessionId);
        const settle = window._cardStopFallbackBySid && window._cardStopFallbackBySid.get(sessionId);
        return {
          reload: reload ? {
            lastReloadAt: reload.lastReloadAt || 0,
            pending: !!reload.pendingTimer,
            inProgress: !!reload.inProgress,
            queued: !!reload.queued,
            lastReason: reload.lastReason || null,
          } : null,
          settle: settle ? {
            index: Number(settle.index) || 0,
            pending: !!settle.timer,
          } : null,
        };
      },
    },
    terminalLiveScreenText: (sessionId) => terminalActivityMonitor.extractLiveScreenLines(sessionId).join('\n'),
    cardQuestionNavigator: {
      refresh: () => cardQuestionNavigator.refresh(),
      state: () => cardQuestionNavigator.getState(),
      update: () => cardQuestionNavigator.updateActive(),
      scrollTo: index => cardQuestionNavigator.scrollToQuestion(index),
      mountFixture: ({ sessionId = 'card-question-nav-e2e', start = 1, count = 6, clear = true } = {}) => {
        if (clear) {
          sessions.set(sessionId, {
            id: sessionId,
            kind: 'codex',
            title: '问题导航 E2E', // i18n-ignore 测试夹具数据
            status: 'idle',
            createdAt: Date.now(),
            lastMessageTime: Date.now(),
          });
          activeMeetingId = null;
          activeSessionId = sessionId;
          currentView = 'card';
          _cardHistoryHydratedSid = sessionId;
          if (window.__studyHide) window.__studyHide();   // 同上：别和学习面板并排
          if (window.__assistantHide) window.__assistantHide(); window.__wirelessHide?.(); window.__cloudHide?.(); window.__teamHide?.(); window.__avatarHide?.(); window.__weclawHide?.(); window.__qingzhouHide?.(); window.__skillPlazaHide?.(); window.__communityHide?.(); window.__welinkBlackboardHide?.(); window.__teammatesHide?.(); window.__webSessionHide?.(); window.__webRoundtableHide?.(); window.__webWorkspaceHide?.(); window.__annualBadgesHide?.();
          if (window.__writingHide) window.__writingHide(); // 2026-09-30 写作面板互斥
          window.__companyRoomsHide?.();
          window.__rulesHide?.(); // 独立页面互斥
          if (window.__ranHide) window.__ranHide(); // 2026-09-04 RAN 工作台面板互斥
          terminalPanelEl.style.display = '';
          terminalPanelEl.classList.remove('home-active');
          emptyStateEl.style.display = 'none';
          const overlay = document.getElementById('msg-overlay');
          overlay.innerHTML = '';
          overlay.classList.remove('hidden');
          window._sessionTurns.clear();
        }
        const answerParagraph = '这是用于拉开卡片距离的回答段落，保持真实 Markdown 卡片的高度和滚动行为。'; // i18n-ignore 测试夹具数据
        for (let offset = 0; offset < count; offset += 1) {
          const index = start + offset;
          window._mountSessionTurnCard(sessionId, {
            id: `question-${index}`,
            role: 'user',
            kind: 'codex',
            text: index === 7
              ? '问题 7：这是实时追加的新问题，导航轨应自动出现新节点。' // i18n-ignore 测试夹具数据
              : `问题 ${index}：请分析第 ${index} 个方案的收益、风险与下一步。`, // i18n-ignore 测试夹具数据
            ts: Date.now() + offset * 2,
          }, { kind: 'codex' });
          window._mountSessionTurnCard(sessionId, {
            id: `answer-${index}`,
            role: 'assistant',
            kind: 'codex',
            text: `### 回答 ${index}\n\n${Array(7).fill(answerParagraph).join('\n\n')}`, // i18n-ignore 测试夹具数据
            ts: Date.now() + offset * 2 + 1,
          }, { kind: 'codex' });
        }
        const overlay = document.getElementById('msg-overlay');
        if (clear) overlay.scrollTop = 0;
        const navStartedAt = performance.now();
        const state = cardQuestionNavigator.refresh();
        return {
          sid: sessionId,
          state,
          navRefreshMs: performance.now() - navStartedAt,
          scrollHeight: overlay.scrollHeight,
          clientHeight: overlay.clientHeight,
        };
      },
      setViewMode: mode => applyViewMode(mode),
      preservePanel: () => preserveAndClearTerminalPanel(),
    },
    probeTerminalReplayResponsiveness: async () => {
      const terminal = new Terminal({ cols: 200, rows: 40, scrollback: 10000, allowProposedApi: true });
      const line = `REPLAY-LINE ${'x'.repeat(186)}\r\n`;
      const text = `\x1b[2J\x1b[H${line.repeat(12000)}`;
      const delays = [];
      let expected = performance.now() + 10;
      const timer = setInterval(() => {
        const now = performance.now();
        delays.push(Math.max(0, now - expected));
        expected = now + 10;
      }, 10);
      const startedAt = performance.now();
      try {
        await replayTerminalSnapshot({ terminal }, { text, operations: null });
        await new Promise(resolve => setTimeout(resolve, 40));
        return {
          bytes: text.length,
          elapsedMs: performance.now() - startedAt,
          heartbeatCount: delays.length,
          maxHeartbeatDelayMs: Math.max(0, ...delays),
        };
      } finally {
        clearInterval(timer);
        try { terminal.dispose(); } catch {}
      }
    },
    applyTerminalRuntimeFrame: (sessionId, lines, observedAt = Date.now()) => {
      const session = sessions.get(sessionId);
      if (!session) return null;
      const runtime = classifySessionRuntimeFrame(session, Array.isArray(lines) ? lines : []);
      const changed = applyPtyRuntimeObservation(session, runtime, observedAt);
      return {
        changed,
        runtime,
        status: session.status,
        runSource: session._runSource || null,
        agentWorking: session._agentWorking || null,
      };
    },
    applyStreamFailure: (sessionId, message, options = {}) => {
      const detected = detectStreamDisconnect(message);
      if (!detected) return { raised: false, issue: null };
      const issue = {
        ...detected,
        occurrenceId: options.occurrenceId || null,
        turnId: options.turnId || null,
      };
      const raised = raiseStreamDisconnectFailure(sessionId, issue, options);
      const session = sessions.get(sessionId);
      return {
        raised,
        issue: session && session.connectionIssue ? { ...session.connectionIssue } : null,
        runtime: session ? getSessionRuntimeTruth(session) : null,
      };
    },
    acknowledgeSessionFailure: (sessionId) => acknowledgeSessionFailureState(sessionId),
    sidebarRenderCoalescerStats: () => sidebarRenderCoalescer.stats(),
    sidebarRenderStats: () => sessionListRenderer.getRenderStats(),
    // 侧栏时间分组 E2E：注入指定 lastMessageTime 的测试会话并重渲，读分组 DOM。
    addFakeSession: (s) => {
      const id = s && s.id; if (!id) return;
      sessions.set(id, Object.assign(
        { id, kind: 'claude', title: id, status: 'idle', lastMessageTime: Date.now(), createdAt: Date.now() }, s));
      renderSessionList();
    },
    addFakeSessions: (items) => {
      for (const s of Array.isArray(items) ? items : []) {
        const id = s && s.id;
        if (!id) continue;
        sessions.set(id, Object.assign(
          { id, kind: 'claude', title: id, status: 'idle', lastMessageTime: Date.now(), createdAt: Date.now() }, s));
      }
      const startedAt = performance.now();
      renderSessionList();
      return { count: sessions.size, renderMs: performance.now() - startedAt };
    },
    clearSessions: () => { sessions.clear(); renderSessionList(); },
    sidebarGroups: () => Array.prototype.map.call(
      document.querySelectorAll('.session-time-group-header'),
      (h) => ({ key: h.dataset.timeGroup, expanded: h.classList.contains('expanded'), count: (h.querySelector('.stg-count') || {}).textContent })),
    sidebarTopItemCount: () => document.querySelectorAll('#session-list .session-item:not(.child)').length,
    clickTimeGroup: (key) => { const h = document.querySelector('.session-time-group-header[data-time-group="' + key + '"]'); if (h) h.click(); },
  };
}
