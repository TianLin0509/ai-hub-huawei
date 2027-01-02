'use strict';
// core/group-chat-watcher.js
// 群聊 PTY 通信工具集（2026-05-03 maintainer 阶段丙）。
// 从 main.js 抽出 5 个 helper：waitCliReady / sendToPty / extractStreamingText /
//   cleanBufLen / checkHostShellTakeover。
//
// 不抽：_gcWaitTurnComplete + _activeWatchers Map + dispatchGroupChatTurn。
//   它们闭包依赖太深（meetingManager/scenes/orchestrator/rtTimeline/rtInjection/
//   sendToRenderer...），一次性抽风险高，
//   留下次专项做（backlog）。
//
// 依赖注入（init）：sessionManager / cliReadyDetector / transcriptTap

const fs = require('fs');
const os = require('os');
const path = require('path');
const { detectHostShellTakeover, detectMissingCliCommand, detectCodexThreadEnded } = require('./host-shell-detector.js');
const { isClaudeFamily, isCodexCliKind, isCodeAgentKind } = require('./ai-kinds.js');
const { classifyProviderFailure } = require('./groupchat-attempt-protocol');
const { isAcpCard, activeUnknownCardTurn } = require('./groupchat-native-member');
// Antigravity (agy) owns the gemini kind; it honours bracketed paste and reports
// work start through its PreInvocation hook, like Claude/Codex.
const isAntigravityKind = kind => /^gemini(?:-resume)?$/.test(String(kind || ''));
const isKimiKind = kind => /^kimi(?:-resume)?$/.test(String(kind || ''));
// Qwen Code 终端方式（#3085）：Ink 输入框把同一块到达的字符当粘贴，紧贴的回车算换行；和 Kimi 一样括号粘贴后单独回车。
const isQwenKind = kind => /^qwen(?:-resume)?$/.test(String(kind || ''));
const { stripAnsi } = require('./ansi-utils.js');
// 选择菜单的按键提示底栏（与 core/choice-menu-screen.js 默认规则同一套），用于发消息前的快速预筛。
const MENU_FOOTER_RE = new RegExp(require('./choice-menu-screen.js').DEFAULT_RULES.footer, 'i');
const {
  RUNTIME_RUNNING,
  advanceRunningAnimationCandidate,
  classifyTerminalRuntime,
} = require('./terminal-runtime-state.js');

// xterm bracketed paste mode markers（标准协议，claude code TUI 完整识别）。
//   marker 之间的内容被 CLI 视作"一次粘贴"整体处理，无需 paste-detect timing 探测，
//   BP_END 之后的 \r 直接作为提交信号被识别。
//   Windows Codex 还会经过按键粘贴缓冲，正文后用非文本键结束缓冲，再提交。
//   DeepSeek 迁移到 Codex 后也走 Codex 分支。
//   marker 常量与分块/settle 原语都在 core/pty-prompt-submit.js，普通会话走同一套。
//   本文件不再直接拼 BP 帧（writeBracketedPaste 负责），所以只引原语不引常量。
const {
  computeSettleMs,
  writeBracketedPaste,
  waitForPasteSettled,
  echoNeedle,
  snapshotPasteMarker,
  pasteStillInInputBox,
  hasPromptInInputLine,
  codeAgentInputState,
} = require('./pty-prompt-submit.js');

let _deps = null;

function init(deps) {
  _deps = deps;
}

function resolveRuntimeKind(sessionManager, sid, fallbackKind) {
  if (!sessionManager || typeof sessionManager.getSession !== 'function') return fallbackKind;
  const session = sessionManager.getSession(sid);
  return (session && session.transcriptKind) || fallbackKind;
}

function writeCodexPromptFile(sessionManager, sid, text) {
  const session = typeof sessionManager.getSession === 'function' ? sessionManager.getSession(sid) : null;
  const baseDir = session && session.cwd ? session.cwd : os.tmpdir();
  const dir = path.join(baseDir, '.hub-codex-prompts');
  fs.mkdirSync(dir, { recursive: true });
  const safeSid = String(sid || 'session').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'session';
  const fp = path.join(dir, `groupchat-${safeSid}-${Date.now()}.md`);
  fs.writeFileSync(fp, text, 'utf8');
  return fp;
}

async function writePromptToSession(sessionManager, sid, prompt, kind) {
  const text = String(prompt || '');
  // Kimi Code 2.x：整段原样一次写进去，长提示词（群聊规则约 2 万字）时 Kimi 还在吃输入，随后的 \r 被当成换行，
  //   整段停在输入框里没提交（绿区 a8b07e39d 真机、本机 2.9.1 复现）。改用括号粘贴并分块写：Kimi 收成「[paste #1 +N lines]」，回车即提交。
  if (isKimiKind(kind) || isQwenKind(kind)) {
    await writeBracketedPaste(sessionManager, sid, text);
    return text;
  }
  if (!isCodexCliKind(kind)) {
    sessionManager.writeToSession(sid, text);
    return text;
  }
  if (/[^\x00-\x7F]/.test(text)) {
    try {
      const fp = writeCodexPromptFile(sessionManager, sid, text);
      const pointerPrompt = [
        `A UTF-8 group-chat prompt has been saved to this file: ${fp}.`,
        'Read that file, follow its instructions exactly, and answer in the language/schema requested inside it.',
        'If it asks for JSON, include the required JSON block exactly.',
        'Do not summarize the prompt file; execute the prompt.',
      ].join(' ');
      sessionManager.writeToSession(sid, pointerPrompt);
      return pointerPrompt;
    } catch (e) {
      console.warn(`[group-chat] failed to write Codex prompt file for ${sid}:`, e && e.message);
    }
  }
  if (text.length <= 8000) {
    sessionManager.writeToSession(sid, text);
    return text;
  }
  const chunkSize = 2048;
  for (let i = 0; i < text.length; i += chunkSize) {
    sessionManager.writeToSession(sid, text.slice(i, i + chunkSize));
    await new Promise(r => setTimeout(r, 12));
  }
  return text;
}

function noteSubmittedPrompt(sid, kind, actualPrompt) {
  if (!isCodexCliKind(kind) && !isClaudeFamily(kind) && !isAntigravityKind(kind)) return;
  const tap = _deps && _deps.transcriptTap;
  if (!tap || typeof tap.notePrompt !== 'function') return;
  try { tap.notePrompt(sid, kind, actualPrompt); }
  catch (e) { console.warn(`[group-chat] transcriptTap.notePrompt failed for ${kind}(${String(sid).slice(0, 8)}):`, e && e.message); }
}

function observeAgentTurnStart(sessionManager, sid, kind) {
  if (!isCodexCliKind(kind) && !isClaudeFamily(kind) && !isAntigravityKind(kind)) return null;
  const tap = _deps && _deps.transcriptTap;
  const canObserveSession = sessionManager
    && typeof sessionManager.on === 'function'
    && typeof sessionManager.removeListener === 'function';
  const canObserveTap = isCodexCliKind(kind)
    && tap && typeof tap.on === 'function' && typeof tap.removeListener === 'function';
  if (!canObserveSession && !canObserveTap) return null;
  const baselineSeq = typeof sessionManager.getAgentTurnStartSeq === 'function'
    ? sessionManager.getAgentTurnStartSeq(sid)
    : 0;
  let started = false;
  let acknowledgement = null;
  let resolveStarted = null;
  const startedPromise = new Promise((resolve) => { resolveStarted = resolve; });
  const settle = (event, source) => {
    if (started) return;
    started = true;
    acknowledgement = {
      source: event.signalSource || source,
      observedAt: Number(event.observedAt || event.startedAt) || Date.now(),
      turnId: event.turnId || null,
    };
    resolveStarted(acknowledgement);
  };
  const sessionListener = (event = {}) => {
    if (event.sessionId !== sid) return;
    if (Number(event.seq) && Number(event.seq) <= baselineSeq) return;
    settle(event, 'agent-turn-started');
  };
  const tapListener = (event = {}) => {
    if (event.hubSessionId !== sid) return;
    settle(event, 'task_started');
  };
  if (canObserveSession) sessionManager.on('agent-turn-started', sessionListener);
  if (canObserveTap) tap.on('turn-started', tapListener);
  return {
    get started() { return started; },
    get acknowledgement() { return acknowledgement; },
    async wait(timeoutMs) {
      if (started) return acknowledgement;
      return Promise.race([
        startedPromise,
        new Promise(resolve => setTimeout(() => resolve(null), Math.max(0, Number(timeoutMs) || 0))),
      ]);
    },
    dispose() {
      if (canObserveSession) sessionManager.removeListener('agent-turn-started', sessionListener);
      if (canObserveTap) tap.removeListener('turn-started', tapListener);
    },
  };
}

function probeStrongPtyWorkStart(sessionManager, sid, kind, probeState) {
  if (!sessionManager || typeof sessionManager.getSessionBuffer !== 'function') return null;
  const raw = String(sessionManager.getSessionBuffer(sid) || '');
  const baselineLength = Math.max(0, Number(probeState.baselineLength) || 0);
  // Prefer bytes produced after this send. Ring truncation/reset falls back to
  // the available buffer rather than silently disabling the probe.
  const current = raw.length >= baselineLength ? raw.slice(baselineLength) : raw;
  // Claude 2.1.32x 底栏用跳列隔开单词（⏸ manual mode on），先还原成空格再剥控制码，底栏规则才认得出（2026-12-03）。
  const clean = stripAnsi(current.replace(/\x1b\[(\d*)G/g, (_m, n) => (Number(n) > 1 ? ' ' : ''))).replace(/\r/g, '\n');
  const runtime = classifyTerminalRuntime(kind, clean.split(/\n/));
  probeState.lastRingRuntime = runtime;
  probeState.lastRingTail = clean.slice(-1200);
  const advanced = advanceRunningAnimationCandidate(probeState.ringCandidate, runtime, Date.now());
  probeState.ringCandidate = advanced.candidate;
  if (!advanced.confirmed || runtime.state !== RUNTIME_RUNNING) return null;
  return {
    source: `pty-${runtime.reason || 'strong-running'}`,
    observedAt: Date.now(),
    turnId: null,
    evidence: runtime.evidence || null,
  };
}

function createLivePtyRuntimeObserver(sessionManager, sid, kind) {
  if (!sessionManager || typeof sessionManager.on !== 'function' || typeof sessionManager.removeListener !== 'function') return null;
  let Terminal;
  try { ({ Terminal } = require('@xterm/headless')); } catch { return null; }
  let terminal;
  // CodeAgent（opentui）按真实窗口尺寸定位绘制，固定 120×30 的探针里输入框和底栏会错位、被挤掉，
  // 卡在框里的正文就认不出来（2026-10-28）。只给 CodeAgent 用会话当前的真实尺寸并跟着 resize；
  // Claude / Codex 的规则按 120×30 调过，保持不变。
  const realSize = isCodeAgentKind(kind);
  const pty = realSize ? sessionManager.sessions?.get?.(sid)?.pty : null;
  const startCols = realSize && Number(pty?.cols) >= 20 ? Number(pty.cols) : 120;
  const startRows = realSize && Number(pty?.rows) >= 5 ? Number(pty.rows) : 30;
  try {
    terminal = new Terminal({
      cols: startCols,
      rows: startRows,
      scrollback: 2000,
      allowProposedApi: true,
      ...(process.platform === 'win32' ? {
        windowsPty: { backend: 'conpty', buildNumber: parseInt(os.release().split('.').pop(), 10) || 0 },
      } : {}),
    });
  } catch { return null; }
  let disposed = false;
  const queue = new (require('./terminal-write-queue').TerminalWriteQueue)(terminal, error => {
    console.warn('[group-chat] live PTY runtime probe write failed:', error && error.message);
  });
  const enqueue = (data) => {
    if (disposed || !data) return;
    queue.enqueue(data);
  };
  const listener = (event = {}) => {
    if (event.sessionId === sid) enqueue(event.data);
  };
  const resizeListener = (event = {}) => {
    if (disposed || event.sessionId !== sid || !(event.cols > 0 && event.rows > 0)) return;
    queue.drain().then(() => { if (!disposed) terminal.resize(event.cols, event.rows); }).catch(() => {});
  };
  sessionManager.on('output', listener);
  if (realSize) sessionManager.on('terminal-resized', resizeListener);
  enqueue(sessionManager.getSessionBuffer(sid) || '');
  return {
    async probe(probeState) {
      if (disposed) return null;
      try { await queue.drain(); } catch { return null; }
      if (disposed) return null;
      const buffer = terminal.buffer && terminal.buffer.active;
      if (!buffer) return null;
      const lines = [];
      const start = Math.max(0, Number(buffer.viewportY) || 0);
      for (let y = start; y < Math.min(buffer.length, start + terminal.rows); y += 1) {
        const line = buffer.getLine(y);
        if (line) lines.push(line.translateToString(true));
      }
      const runtime = classifyTerminalRuntime(kind, lines);
      probeState.lastLiveRuntime = runtime;
      probeState.lastLiveLines = lines.slice(-12);
      probeState.lastLiveScreen = lines;
      const advanced = advanceRunningAnimationCandidate(probeState.liveCandidate, runtime, Date.now());
      probeState.liveCandidate = advanced.candidate;
      if (!advanced.confirmed || runtime.state !== RUNTIME_RUNNING) return null;
      return {
        source: `pty-${runtime.reason || 'strong-running'}`,
        observedAt: Date.now(),
        turnId: null,
        evidence: runtime.evidence || null,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      sessionManager.removeListener('output', listener);
      if (realSize) sessionManager.removeListener('terminal-resized', resizeListener);
      queue.dispose();
      try { terminal.dispose(); } catch {}
    },
  };
}

// 最近一次探针是否已经把屏幕读成「正在跑」。这里刻意不要求动画确认帧：
//   waitForAgentWorkStart 只在 confirmed 时才返回，而「未确认但确实在跑」正是
//   最不该补回车的状态。用作补 Enter 的否决条件，而不是开工的肯定证据。
function looksAlreadyRunning(probeState) {
  if (!probeState) return false;
  return (probeState.lastLiveRuntime && probeState.lastLiveRuntime.state === RUNTIME_RUNNING)
    || (probeState.lastRingRuntime && probeState.lastRingRuntime.state === RUNTIME_RUNNING);
}

// observerOnly：只认 CLI 回报的开工（提交 hook 等），画面探测照常跑（供后面判断输入框），但不拿它当送达证据。
// CodeAgent 终端里正挂着选择框（权限确认、信任目录、版本提醒）：Hub 不替人选。
// 真机 K1（S8IW / G3）：改回终端后 CodeAgent 弹了选择框，第一条群消息写进去后一直等开工，静默卡 300 秒。
// 只看渲染后的屏幕（不扫只增的原始缓冲：OpenTUI 差量重绘不重发底栏，历史回答、问题回显里的同样字样会误判，复核 9437636da P1-1），
// 而且只认「整行就是选择框底栏」、并且画在最后一个输入框之后的那一行；问题回显、流式回答、上方历史正文都不算。
const CHOICE_FOOTER_LINE = [
  // 信任目录框写作「Select option ↑ ↓ | Confirm Enter | No, exit Esc」（core/claude-trust-dialog.js）。
  /^\s*(?:[│┃|]\s*)?Select(?:\s+\w+)?\s*↑\s*↓\s*\|\s*Confirm Enter\s*\|/i,
  // OpenTUI 选择框「Navigate ↑ ↓ | Select enter | Back esc」（core/choice-menu-screen.js）。
  /^\s*(?:[│┃|]\s*)?Navigate\s*↑\s*↓\s*\|.*\bSelect\s+enter\b/i,
  /^\s*(?:[│┃|]\s*)?(?:Use ↑\/↓ to move|press enter to confirm|Enter to confirm\s*[·|]\s*Esc to\b)/i,
];
// 只认输入框本身；底部状态栏（Bypass (Cycle shift+tab) | GLM）在居中弹窗盖住输入框时仍留在最底下，不能当输入行（复核 99295072b）。
const CODEAGENT_INPUT_ROW = /Anything I can assist you with|^\s*[│┃]\s*>\s/;
function renderedChoiceDialog(lines) {
  if (!Array.isArray(lines) || !lines.length) return false;
  const footer = lines.findLastIndex(line => CHOICE_FOOTER_LINE.some(re => re.test(String(line || ''))));
  if (footer < 0) return false;
  // Bypass 权限警告框（❯ 1. No, exit / 2. Yes, I accept）交给 codeagent-input-guard 按会话权限档处理，不在这里拦。
  try { if (require('./claude-trust-dialog.js').detectBypassWarningInLines(lines)) return false; } catch { /* 认不出就按普通框 */ }
  return footer > lines.findLastIndex(line => CODEAGENT_INPUT_ROW.test(String(line || '')));
}
const CHOICE_PENDING_AFTER_WRITE = '终端里弹出了一个选择框在等人处理，CodeAgent 没有开始处理这条消息（未发出）；Hub 没有替你按回车选择。请点「打开 CLI」在终端里处理完，再重发这条。';

async function waitForAgentWorkStart(observer, sessionManager, sid, kind, timeoutMs, probeState, livePtyObserver, { observerOnly = false } = {}) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  while (Date.now() < deadline) {
    if (observer && (observer.started || observer.resolved)) return observer.acknowledgement;
    const pty = (livePtyObserver && await livePtyObserver.probe(probeState))
      || probeStrongPtyWorkStart(sessionManager, sid, kind, probeState);
    if (pty && !observer?.clientSubmissionId && !observerOnly) return pty;
    // 没开工（开工探测之后、屏幕也不在跑）、渲染屏上却停在选择框上：立刻收手，不干等到超时、也不补回车替人选。
    if (probeState && isCodeAgentKind(kind) && livePtyObserver && !pty && !looksAlreadyRunning(probeState)
        && renderedChoiceDialog(probeState.lastLiveScreen)) { probeState.choiceDialog = true; return null; }
    await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))));
  }
  if (observer && (observer.started || observer.resolved)) return observer.acknowledgement;
  const pty = (livePtyObserver && await livePtyObserver.probe(probeState))
    || probeStrongPtyWorkStart(sessionManager, sid, kind, probeState);
  if (observer && (observer.started || observer.resolved)) return observer.acknowledgement;
  return observer?.clientSubmissionId || observerOnly ? null : pty;
}

// Codex 的「任务进行中，命令被禁用」提示。TUI 重绘会把旧提示再画一遍，所以不看输出流，
// 只数可见屏幕上的条数：提交后比提交前多了，才是这一次被拒。
const CODEX_BUSY_REJECTION_RE = /is disabled while a task is in progress/i;
async function visibleBusyRejections(livePtyObserver) {
  if (!livePtyObserver) return 0;
  const state = { liveCandidate: null, ringCandidate: null };
  await livePtyObserver.probe(state);
  return (state.lastLiveScreen || []).filter(line => CODEX_BUSY_REJECTION_RE.test(line)).length;
}
async function codexRejectedBusyCommand(livePtyObserver, baseline, waitMs = 1200) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await visibleBusyRejections(livePtyObserver) > baseline) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

// /new、/clear（可带参数）在 Codex 里都是结束当前线程、开一条新线程。
const CODEX_THREAD_SWITCH_COMMAND_RE = /^\s*\/(?:new|clear)(?:\s|$)/i;
// Codex 在 /new 时不报任何 hook（新线程要到第一次提问才发 SessionStart），CLI 自己的执行
// 证据是它打印的「To continue this session … (<刚结束的线程 id>)」。确认时把结论记在会话上，
// 等新线程的 SessionStart 迟到时，改绑判定不必再从已经滚远的缓冲区里找这句话。
async function waitCodexThreadSwitch(sessionManager, sid, sidBefore, livePtyObserver, busyBaseline, fromMark, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const now = sessionManager.getSession?.(sid)?.codexSid || null;
    if (now && now !== sidBefore) return 'switched';
    // 缓冲区写满 1MB 后长度不再增长，按长度截取永远是空串：用累计输出标记取新输出。
    const fresh = typeof sessionManager.getSessionOutputSince === 'function'
      ? sessionManager.getSessionOutputSince(sid, fromMark)
      : String(sessionManager.getSessionBuffer?.(sid) || '');
    if (sidBefore && detectCodexThreadEnded(fresh, sidBefore)) {
      sessionManager.noteCodexThreadEnded?.(sid, sidBefore);
      return 'switched';
    }
    if (await visibleBusyRejections(livePtyObserver) > busyBaseline) return 'rejected';
    if (Date.now() >= deadline) return 'timeout';
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

// 画面上不再有带动画的工作行持续一小段时间，才算收尾结束；最多等 20 秒。
async function waitCodexSettled(livePtyObserver, { quietMs = 1500, maxMs = 20000 } = {}) {
  if (!livePtyObserver) { await new Promise(resolve => setTimeout(resolve, quietMs)); return; }
  const start = Date.now();
  let lastBusyAt = Date.now();
  const state = { liveCandidate: null, ringCandidate: null };
  while (Date.now() - start < maxMs) {
    if (await livePtyObserver.probe(state)) lastBusyAt = Date.now();
    if (Date.now() - lastBusyAt >= quietMs) return;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

async function clearCodexInputLine(sessionManager, sid, kind) {
  if (!isCodexCliKind(kind)) return false;
  // Codex can keep an unsubmitted prompt in the input box after zero-echo /
  // timeout. Clear the line before an automatic rewrite so the next prompt
  // does not concatenate with the previous file-pointer prompt.
  sessionManager.writeToSession(sid, '\x15'); // Ctrl+U
  await new Promise(r => setTimeout(r, 80));
  return true;
}

function writeSubmitSignal(sessionManager, sid, kind, attempt = 0) {
  if (!isCodexCliKind(kind)) {
    sessionManager.writeToSession(sid, '\r');
    return 'cr';
  }
  const variants = ['\r', '\n', '\r\n'];
  const signal = variants[Math.max(0, Number(attempt) || 0) % variants.length];
  sessionManager.writeToSession(sid, signal);
  if (signal === '\n') return 'lf';
  if (signal === '\r\n') return 'crlf';
  return 'cr';
}

async function writeSubmitFallbackSignals(sessionManager, sid, kind, tries = 1, gapMs = 150) {
  const total = isCodexCliKind(kind) ? Math.max(1, Number(tries) || 1) : 1;
  for (let i = 0; i < total; i += 1) {
    writeSubmitSignal(sessionManager, sid, kind, i);
    if (i < total - 1) {
      await new Promise(r => setTimeout(r, gapMs));
    }
  }
}

// ---------------------------------------------------------------------------
// waitCliReady — 群聊发送 prompt 前的等待轮询。判定逻辑独立到
//   core/group-chat-cli-ready-detector.js（marker + buffer 静默双门 + monotonic guard）。
//   timeout 提到 60s 兜底（Claude Opus 1M 启动 + 配置加载在慢机可能 30s+）。
// 启动被提示框或别的画面挡住、问题发不出去时，把当时的屏幕记到本地日志，只弹一次的提醒也能事后查到原文。
// 终端最后几行（≤5 行、每行 ≤160 字，去控制符、脱敏家目录/用户名/密钥）：「CLI 已退出」提示里给用户看的退出原因。
function terminalTailLines(buffer, max = 5) {
  const { sanitize } = require('./env-check');
  return require('./host-shell-detector').cleanPromptTitles(stripAnsi(String(buffer || '').slice(-20000))).split(/[\r\n]+/)
    .map(line => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim()).filter(Boolean)
    // 再过一遍密钥规则（Codex 复审）：sanitize 只认 sk-/Bearer 等带前缀的；部门 Key 常是无前缀长串或 JSON 字段，命中就整行隐去。
    .slice(-max).map(line => (require('./secret-guard').findSecret(line) ? '（这一行疑似含密钥，已隐去）' : sanitize(line).slice(0, 160)));
}

// 回答进行中，Claude / Codex 停在权限确认或提问菜单上（会话早已过了启动后的一分钟，上面的启动期检查不管）：
// 这时粘贴进去的第二条消息会被菜单吞掉，紧跟的回车还会替用户选中高亮项（通常是「Yes」）——
// 消息没执行，还替人批准了一次工具调用（2026-11-21 单测复现「执行中发的第二条消息没执行」）。
// 只读终端缓冲（无界面 xterm 回放成最后一屏，core/choice-menu-screen.js 认菜单），不发任何按键。
// skip(lines)：命中就不算拒发菜单，交给后面的专用处理（CodeAgent 的 bypass 警告框由 codeagent-input-guard 自动选 Yes）。
async function visibleChoiceMenu(sessionManager, sid, { makeScreen, skip } = {}) {
  const buffer = String(sessionManager.getSessionBuffer?.(sid) || '');
  // 快速排除：最近输出里没有「光标符号 + 编号选项」，也没有「光标符号 + 按键提示底栏」（无编号的方向键菜单，
  // 如 CodeAgent 授权框，2026-11-27 审查）就不可能有菜单，不必回放。
  // Windows ConPTY 用光标右移（ESC[nC）代替空格：先还原成空格再匹配，否则「❯ Allow once」会被拼成「❯Allowonce」漏判。
  const recent = require('./group-chat-cli-ready-detector.js').terminalText(buffer.slice(-8000));
  if (!/[❯›▶►→]\s*\d{1,2}[.)]\s/.test(recent)
    && !(/[❯›▶►→]\s*\S/.test(recent) && MENU_FOOTER_RE.test(recent))) return null;
  let screen = null;
  try {
    screen = (makeScreen || require('./claude-trust-dialog.js').createTrustScreen)();
    if (!screen) return null;
    screen.write(buffer.slice(-200000));
    const lines = await screen.lines();
    if (skip && skip(lines)) return null;
    return require('./choice-menu-screen').detectChoiceMenu(lines);
  } catch { return null; }
  finally { try { screen?.dispose(); } catch { /* 已释放 */ } }
}

// Codex 停在自己的登录界面（「Sign in with ChatGPT / Device code / API key」选择、设备码页、浏览器授权页）：
// 这时粘贴进去的消息会被吞掉，紧跟的回车还会替用户选中一种登录方式（2026-12-09 隔离实例实测：回车触发了设备码登录）。
// 只看当前可见的一屏（无界面 xterm 回放，和 visibleChoiceMenu 同一做法），不发任何按键：
// - 登录完 Codex 会清屏画出输入框，旧登录页随清屏消失，不再拦（复审 72fe68f74 新 P1-1）；
// - 当前屏已有正常输入框就不是登录界面；授权地址要和登录框的提示一起出现才算，
//   正常对话里贴出这条地址或引用登录提示不拦（复审 72fe68f74 新 P1-2）。
const CODEX_LOGIN_PROMPT = 'codex-login-required';
const CODEX_LOGIN_URL_RE = /auth\.openai\.com\/(?:codex\/device|oauth\/authorize)/i;
function codexLoginCues(text) {
  const menu = /Sign\s*in\s*(?:with\s*(?:ChatGPT|Device\s*Code)|another\s*way)/i.test(text) && /Press\s*enter\s*to\s*continue/i.test(text);
  const code = /one-time\s*code/i.test(text) && /Finish\s*signing\s*in|Enter\s*this\s*one-time\s*code/i.test(text);
  const url = CODEX_LOGIN_URL_RE.test(text)
    && /Press\s*esc\s*to\s*cancel|Finish\s*signing\s*in|Continue\s*only\s*if\s*you\s*started\s*this\s*login/i.test(text);
  return menu || code || url;
}
// 正常输入框：占位提示、底栏的上下文余量、或光标符号后不是编号选项（登录菜单的高亮项是「› 1. Sign in…」）。
function codexPromptVisible(lines) {
  return lines.some(line => /Ask\s*Codex\s*to\s*do\s*anything|\d+%\s*context\s*left|Context\s*\d+%/i.test(line)
    || /^\s*›(?:\s*$|\s+(?!\d+[.)]\s)\S)/.test(line));
}
async function codexLoginScreen(buffer, { makeScreen } = {}) {
  const raw = String(buffer || '');
  // 快速排除：最近输出里连登录字样都没有，不必回放。
  if (!codexLoginCues(require('./group-chat-cli-ready-detector.js').terminalText(raw.slice(-12000)).slice(-3000))) return false;
  let screen = null;
  try {
    screen = (makeScreen || require('./claude-trust-dialog.js').createTrustScreen)();
    if (!screen) return false;
    screen.write(raw.slice(-200000));
    const lines = (await screen.lines()).filter(line => line.trim());
    if (codexPromptVisible(lines)) return false;
    return codexLoginCues(lines.join('\n'));
  } catch { return false; }
  finally { try { screen?.dispose(); } catch { /* 已释放 */ } }
}

async function logStartupBlock(sid, reason, buffer, { dataDir, makeScreen } = {}) {
  let screen = null;
  try {
    screen = (makeScreen || require('./claude-trust-dialog.js').createTrustScreen)();
    if (!screen) return;
    screen.write(String(buffer || '').slice(-200000));
    const lines = (await screen.lines()).filter(line => line.trim()).slice(-40)
      .map(line => line.replace(/[A-Za-z]:[\\/][^\s"]*/g, '<PATH>').trim().slice(0, 200));
    const dir = path.join(dataDir || require('./data-dir').getHubDataDir(), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'codeagent-startup-blocks.log');
    if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), session: String(sid).slice(0, 8), reason, lines }) + '\n');
  } catch { /* 记录失败不能影响发送结果。 */ } finally { try { screen && screen.dispose(); } catch {} }
}

// 发送前在等终端就绪（冷启动）：1 秒内就绪不提示（防闪），超过 1 秒告诉调用方一次，卡片写「正在等终端就绪」。
function noticeWaitingReady(readyPromise, options) {
  const onWaiting = options && options.onWaitingReady;
  if (typeof onWaiting !== 'function') return readyPromise;
  const startedAt = Date.now();
  const timer = setTimeout(() => {
    if (sendCancelled(options)) return;
    try { onWaiting({ startedAt }); } catch (error) { console.warn('[group-chat] onWaitingReady threw:', error && error.message); }
  }, 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return Promise.resolve(readyPromise).finally(() => clearTimeout(timer));
}

// 这条发送已被停止 / 取消（整房停止、派工撤销、群被删或成员被移出、CodeAgent 停止、本次重试被收回）。
function sendCancelled(options) {
  if (!options) return false;
  if (options.codeagentSubmission?.cancelled || options.submissionSignal?.aborted) return true;
  try { return typeof options.shouldSubmit === 'function' && !options.shouldSubmit(); } catch { return false; }
}
// Kimi 停在信任框（预信任没生效，或用户自己的目录）：连续看到这么久就不再等，本轮落成失败终态（负责人 #1730）。
const KIMI_TRUST_PENDING_MS = 2000;
const KIMI_TRUST_MESSAGE = 'Kimi 在等你确认是否信任这个文件夹：点「打开 CLI」确认后，重新发这条消息';
const CANCELLED_BEFORE_SEND = Object.freeze({ ok: false, stopped: true, notSent: true, sendStatus: 'stopped', reason: '本条已取消，消息未发出' });

// cancelOptions：等就绪期间这条被停止就立刻返回 false，不空等满 maxMs（调用方再用 sendCancelled 区分是停止还是超时）。
// cancelOptions.isAlive（可选）：调用方绑定的会话实例是否还在；不在了（关掉、休眠、同号换成新实例）立即退出，不给新实例下结论。
async function waitCliReady(sid, kind, maxMs = 60000, cancelOptions = null) {
  const isAlive = cancelOptions && cancelOptions.isAlive;
  const gone = () => typeof isAlive === 'function' && !isAlive();
  const { sessionManager, cliReadyDetector } = _deps;
  const native = (sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid));
  if (native) {
    try { await native.start(); return native.runtime.connection === 'connected'; }
    catch (error) { console.warn('[codex-native] ready failed:', error.message); return false; }
  }
  const nativeClaude = sessionManager.getNativeClaude?.(sid);
  if (nativeClaude) {
    await nativeClaude.start();
    return nativeClaude.runtime.connection === 'connected' && !nativeClaude.unreconciled;
  }
  const start = Date.now();
  const readyKind=isCodexCliKind(kind) ? 'codex' : isCodeAgentKind(kind) ? 'codeagent' : isClaudeFamily(kind) ? 'claude' : String(kind).replace(/-resume$/,'');
  // CodeAgent 兜底：按字节流认不出时看终端画面本身（2026-11-30 黄区群聊成员一直 cli-not-ready）。
  // CodeAgent 顶部公告（11-30 起是长文、逐字重画）一直在滚，字节流的「画面稳定」等不到，滚久了还会把输入框挤出 1 MB 终端记录；
  // 画面镜像是完整的终端状态。3 秒后打开一次、复用到结束，按 codeAgentScreenIdle 的条件连续 1.5 秒成立才算就绪。
  const screenReady = readyKind === 'codeagent' ? createCodeAgentScreenReady(sessionManager, sid, cliReadyDetector) : null;
  let kimiTrustSince = 0;
  try {
    while (Date.now() - start < maxMs) {
      if (sendCancelled(cancelOptions) || gone()) return false;
      const buf = sessionManager.getSessionBuffer(sid) || '';
      // Time the CLI has already been silent counts toward the stable window.
      if (cliReadyDetector.isReady(sid, readyKind, buf, { lastOutputAt: sessionManager.getGroupChatLastActivity?.(sid) || 0 })) return true;
      // Kimi 停在信任框：连续看到 2 秒就不再干等；只在本次调用自己的 options 上做标记，由发送方当场落成失败终态（负责人 #1730）。
      //   不留模块级状态、不替用户按键：用户点「打开 CLI」确认后重新发，就是一轮新消息。
      if (readyKind === 'kimi' && cliReadyDetector.kimiTrustVisible?.(buf)) {
        if (!kimiTrustSince) kimiTrustSince = Date.now();
        if (Date.now() - kimiTrustSince >= KIMI_TRUST_PENDING_MS) { if (cancelOptions) cancelOptions.kimiTrustBlocked = true; return false; }
      } else kimiTrustSince = 0;
      if (screenReady && Date.now() - start >= CODEAGENT_SCREEN_READY_AFTER_MS && await screenReady.check()) {
        if (gone()) return false;
        cliReadyDetector.markReady?.(sid);
        return true;
      }
      await new Promise(r => setTimeout(r, screenReady && Date.now() - start >= CODEAGENT_SCREEN_READY_AFTER_MS ? 250 : 100));
    }
    return false;
  } finally { screenReady?.dispose(); }
}

const CODEAGENT_SCREEN_READY_AFTER_MS = 3000;
const CODEAGENT_SCREEN_QUIET_MS = 1500;
// 画面上是「空闲、可以打字」的普通输入框：屏幕判为空闲（不在回答）、空输入框占位可见、没有选择框 / 权限框 / Rewind 菜单 /
// Bypass 警告、没有登录等阻断提示。
function codeAgentScreenIdle(lines, cliReadyDetector) {
  const picker = require('./codeagent-model-picker');
  if (require('./terminal-runtime-state').classifyTerminalRuntime('codeagent', lines).state !== 'idle') return false;
  if (!picker.promptInputReady(lines)) return false;
  if (require('./choice-menu-screen').detectChoiceMenu(lines) || lines.some(line => /^\s*(?:[│┃]\s*)?Rewind to message\b/i.test(line))) return false;
  if (require('./claude-trust-dialog').detectBypassWarningInLines(lines)) return false;
  const text = lines.join('\n');
  const blockers = (cliReadyDetector.BLOCKERS || require('./group-chat-cli-ready-detector').BLOCKERS)?.codeagent || [];
  return !blockers.some(re => re.test(text));
}
function createCodeAgentScreenReady(sessionManager, sid, cliReadyDetector) {
  const picker = require('./codeagent-model-picker');
  let opening = null, screen = null, failed = false, disposed = false, previous = null, since = 0;
  return {
    async check() {
      if (failed || disposed) return false;
      try {
        if (!screen) {
          opening ||= picker.openSessionScreen(sessionManager, sid);
          screen = await opening;
          if (disposed) { screen.dispose(); return false; }
        }
        const lines = await screen.lines();
        if (!codeAgentScreenIdle(lines, cliReadyDetector)) { previous = null; return false; }
        // 公告行在滚，不算画面在变（与模型菜单 waitQuiet 同一口径）。
        const text = require('./group-chat-cli-ready-detector').withoutAnnouncement(lines).join('\n');
        if (text !== previous) { previous = text; since = Date.now(); return false; }
        return Date.now() - since >= CODEAGENT_SCREEN_QUIET_MS;
      } catch { failed = true; return false; }
    },
    dispose() { disposed = true; try { screen?.dispose(); } catch { /* 读屏结束 */ } },
  };
}

// ---------------------------------------------------------------------------
// sendToPty — 发送 prompt 到 PTY 并回车。
// 设计：CLI 初始化是持久状态，只需做一次。session-manager 的 groupChatReady 缓存
//       让第 2-N 轮跳过冷启动等待，直接走快路径。
// **关键约束（历史 bug 重现于 2026-04-30）**：Claude/Gemini/Codex 三家都是 TUI alt-screen 程序，
//   把紧贴到达的字符当"粘贴"事件 → 粘贴里的 '\r' 被当文本换行符而不是 Enter 提交。
//   所以 prompt 和 '\r' **必须分两次 write**，中间留 TUI 消化窗口；不能合并 `prompt + '\r'`。
// options.requireReady=false：跳过冷启动 waitCliReady（2026-09-03）。
//   普通会话的输入框就摆在用户面前，CLI 显然已经在跑；再等一次 60s 的 ready 轮询
//   只会把"打完字立刻发出去"变成有时要等几十秒。群聊派发默认仍为 true。
const promptSubmissionQueues = new Map();
const codeAgentSubmissions = new Map();
const codeAgentStops = new Map();
function assertCodeAgentSubmission(options) {
  const ticket = options.codeagentSubmission;
  if (ticket?.modelWaited && !require('./session-model-pin').sameSessionExecution(ticket.execution, _deps.sessionManager, ticket.sessionId)) ticket.cancelled = true;
  if (ticket?.cancelled) throw Object.assign(new Error('已请求停止，未继续写入终端'), {
    code: 'codeagent-stop-requested', notSent: !ticket.submitted,
  });
}
function awaitCodeAgentSubmission(operation, options) {
  const ticket = options.codeagentSubmission;
  return ticket ? Promise.race([operation, ticket.stopped.then(() => assertCodeAgentSubmission(options))]) : operation;
}
// Only attempts stopped at the model gate are retained after completion. The
// original body stays in its suspended call; this cache holds its digest/result,
// never a second replay job. A new physical session has a different owner.
const modelSubmissionResults = new WeakMap();
// CodeAgent-Lite 改回终端（core/codeagent-serve-session.js SERVE_FALLBACK_HANDOVER）：
//   - 正在改建时到达的消息：等终端会话建好再按正常流程发送；
//   - 发送当口 serve 刚好起不来：这条没送进 serve（notSent），等改建完成后用原文、新提交编号重新完整发送一次。
//     规则 / 工作区规则回执按新会话重新登记（旧回执已标为失败），不会叠两份规则；新编号避开旧会话的回执与去重记录。
// 只重来一次；改建失败或超时明确结算未发出。
const SERVE_HANDOVER = 'SERVE_FALLBACK_HANDOVER';
function serveFallbackRetryOptions(options = {}, sid = '') {
  const id = options.clientSubmissionId || options.submissionReceipt?.clientSubmissionId || '';
  // 发送回执是按旧 serve 会话建的（只认原生确认）；改成终端会话后要认终端的 prompt-submitted，否则干等到超时报卡住。
  const manager = _deps?.sessionManager;
  if (options.submissionReceipt?.nativeOnly === true && sid) {
    const driver = manager?.getNativeSession?.(sid);
    if (!driver || driver.isCliProvider) options.submissionReceipt.nativeOnly = false;
  }
  const next = { ...options, serveFallbackRetried: true, requireReady: true,
    ...(id ? { clientSubmissionId: `${String(id).slice(0, 140)}-pty` } : {}) };
  delete next.serveFallbackOuterRetry;
  delete next.serveFallbackNoResend;
  return next;
}

async function submitAfterServeFallback(manager, sid, prompt, kind, options) {
  const waitStartedAt = Date.now();
  let failureEvent;
  let markFailed;
  const reportedFailure = new Promise(resolve => { markFailed = resolve; });
  const onResult = event => {
    if (event?.sessionId !== sid || event.ok !== false) return;
    failureEvent = event;
    markFailed(false);
  };
  manager.on?.('card-run-fallback-result', onResult);
  let ready = false;
  // waitServeFallback owns the deadline. The DSH result event can also settle
  // the wait immediately, even if the transition wait has not finished.
  try { ready = await Promise.race([manager.waitServeFallback(sid), reportedFailure]); }
  catch { /* 改建异常也没有发出 */ }
  finally { manager.removeListener?.('card-run-fallback-result', onResult); }
  const session = ready && !failureEvent && manager.getSession?.(sid);
  const driver = session && manager.getNativeSession?.(sid);
  // Some terminal adapters still expose a send driver. Reject the old card
  // driver even if its session metadata has already switched to terminal mode.
  if (!session || isAcpCard(session) || driver?.fellBack || driver?.closed) {
    const outcome = manager.lastRebuildOutcome?.(sid);
    const outcomeReason = outcome?.ok === false && outcome.at >= waitStartedAt ? outcome.reason : '';
    const reasonText = outcomeReason || failureEvent?.message || '';
    const reason = /^(成员已被关闭|session-closed)$/.test(reasonText) ? 'card-fallback-member-closed'
      : /^(成员已休眠|session-suspended)$/.test(reasonText) ? 'card-fallback-member-suspended' : 'card-fallback-failed';
    return { ok: false, notSent: true, sendStatus: 'rejected', error: 'card-fallback-failed',
      reason, message: classifyProviderFailure({ reason }).summary };
  }
  return sendToPty(sid, prompt, session.kind || kind, serveFallbackRetryOptions(options, sid));
}
// 控制器投递时带 CHANNEL_ROUTED 回到这里，走下面原有的闭环发送。不受管的会话（开关全关时全部会话）一步不改。
const CHANNEL_ROUTED = Symbol.for('ai-hub.channel-routed');
function sendToPty(sid, prompt, kind, options = {}) {
  const manager = _deps.sessionManager;
  if (!options[CHANNEL_ROUTED]) {
    const refused = manager?.channelSendRefusal?.(sid);
    if (refused) return Promise.resolve(refused);
  }
  if (!options[CHANNEL_ROUTED] && manager?.isChannelManaged?.(sid)) {
    const source = ['user', 'group', 'auto'].includes(options.channelSource) ? options.channelSource : 'group';
    // 破坏性 / 换线程斜杠命令在进控制器、待发箱之前拦下；按来源写说明（群聊 / 自动投递的回执写给发送方）。
    // literal:true（用户确认按原文发送）只豁免「没有这个命令 / 需要在终端里做」的判定（随选项进控制器与待发箱）；
    // 破坏性命令照拦（CLI 只认首个词，按原文送进去照样会被执行）。
    if (typeof prompt === 'string') {
      const blocked = require('./slash-command-route').blockedForSession(manager.getSession?.(sid), prompt, { source });
      if (blocked) return Promise.resolve({ ok: false, notSent: true, blocked: true, sendStatus: 'rejected', error: 'slash-blocked', message: blocked });
    }
    return manager.getChannelController().submit(sid, prompt, source, options,
      (text, opts) => sendToPty(sid, text, kind, { ...opts, [CHANNEL_ROUTED]: true }));
  }
  if (!options.serveFallbackRetried && manager?.serveFallbackPending?.(sid)) {
    // 调用方自己改发（会议带图的消息，serveFallbackNoResend）：不等改建后用原文发进终端，原样交回 SERVE_FALLBACK_HANDOVER（复核 R1b P1-3）。
    if (options.serveFallbackNoResend) return Promise.reject(Object.assign(new Error('这个会话正在改回终端方式，消息没有发出'), { code: SERVE_HANDOVER, notSent: true }));
    return submitAfterServeFallback(manager, sid, prompt, kind, options);
  }
  const task = sendToPtyOnce(sid, prompt, kind, options);
  // serveFallbackOuterRetry：外层（梦境索引等自带回执的包装）自己负责等改建后重试，这里原样抛出，免得外层回执错位。
  const supportsCardFallback = isCodeAgentKind(kind) || /^deepseek-acp(?:-resume)?$/.test(kind);
  if (options.serveFallbackRetried || options.serveFallbackOuterRetry || !supportsCardFallback
      || typeof manager?.waitServeFallback !== 'function') return task;
  return task.catch(error => {
    if (error?.code !== SERVE_HANDOVER || error.notSent !== true) throw error;
    return submitAfterServeFallback(manager, sid, prompt, kind, options);
  });
}
function sendToPtyOnce(sid, prompt, kind, options = {}) {
  const manager = _deps.sessionManager;
  if (!isCodeAgentKind(kind) || options.codeagentModelPick || !options.clientSubmissionId) {
    return sendToPtyAttempt(sid, prompt, kind, options);
  }
  let sessions = modelSubmissionResults.get(manager);
  if (!sessions) modelSubmissionResults.set(manager, sessions = new Map());
  let attempts = sessions.get(sid);
  if (!attempts) sessions.set(sid, attempts = new Map());
  const id = options.clientSubmissionId;
  const digest = require('node:crypto').createHash('sha256').update(String(prompt)).update(JSON.stringify(options.attachments || [])).digest('hex');
  const pins = require('./session-model-pin');
  const execution = pins.captureSessionExecution(manager, sid);
  const previous = attempts.get(id);
  if (previous) {
    if (previous.invalidated || !pins.sameSessionExecution(previous.execution, manager, sid)) {
      previous.invalidated = true; previous.execution = null;
      const uncertain = previous.dispatched && !previous.notSent;
      return Promise.resolve({ ok: false, stopped: true, notSent: !uncertain, ...(uncertain ? { unconfirmed: true } : {}),
        code: 'submission-session-changed', message: '该消息属于此前会话，未向新会话重发；原结果请核对历史。' });
    }
    if (previous.digest !== digest) return Promise.resolve({ ok: false, stopped: true, notSent: true,
      code: 'submission-id-conflict', message: '同一消息编号对应的正文或附件已变化，未发送。' });
    if (previous.promise) return previous.promise;
  }
  const record = { digest, execution, blocked: previous?.blocked === true, dispatched: false };
  const task = sendToPtyAttempt(sid, prompt, kind, options, record);
  record.promise = task; attempts.set(id, record);
  const finished = (result, error) => {
    record.notSent = result?.notSent === true || error?.notSent === true;
    const retryableBeforeHandoff = error?.retryableBeforeHandoff === true && record.notSent
      && error.stopped !== true && !error.unconfirmed && !record.handedOff && !record.invalidated
      && pins.sameSessionExecution(record.execution, manager, sid);
    if (retryableBeforeHandoff) {
      // Retain only the identity/digest: the rejected Promise must not become
      // a fake retry. The next attempt still owns this model-gated receipt.
      record.promise = null;
    } else if (!record.blocked && attempts.get(id) === record) attempts.delete(id);
  };
  task.then(result => finished(result), error => finished(null, error));
  return task;
}

// 群聊 / 小队派给成员的消息在等用户确认模型时的上限（负责人 #1363 C，2026-12-10 定 3 分钟）：
// 确认入口在成员会话里，用户看群聊时看不到；以前没有上限，这一棒会永远停在「进行中」（#69「模型命令尚未确认」）。
const GROUP_MODEL_CONFIRM_LIMIT_MS = 3 * 60 * 1000;
async function ensureModelBeforeSubmission(sid, options, ticket, submission) {
  const manager = _deps.sessionManager;
  // IPC 首发需要明确结束调用；后台群聊/团队派工仍保留原消息等待用户确认。
  const confirm = options.waitForModelConfirmation === false ? null : _deps.confirmSessionModel;
  for (;;) {
    try { await manager.ensureSessionModelReady(sid, { deferModelNotice: typeof confirm === 'function' }); return; }
    catch (error) {
      if (error.code !== 'SESSION_MODEL_UNAVAILABLE' || typeof confirm !== 'function') throw error;
      if (submission) submission.blocked = true;
      const controller = new AbortController();
      const pins = require('./session-model-pin'), execution = pins.captureSessionExecution(manager, sid);
      const valid = () => !ticket?.cancelled && pins.sameSessionExecution(execution, manager, sid)
        && (!options.shouldSubmit || options.shouldSubmit());
      if (!valid()) throw Object.assign(new Error('会话或派工已取消，本条消息未发送。'), { stopped: true, notSent: true });
      ticket.active = true; ticket.modelPending = true; ticket.modelWaited = true;
      ticket.execution = execution; ticket.sessionId = sid; ticket.cancelModel = () => controller.abort();
      const poll = setInterval(() => { if (!valid()) controller.abort(); }, 250);
      poll.unref?.();
      // 群聊里的成员：卡片和小队进度条马上写「在等你确认模型」；超过上限这条就不发了，落「未发出」。
      const groupLimit = options.groupAnswer || options.metadata?.meetingId
        ? Number(options.modelConfirmLimitMs ?? _deps.modelConfirmLimitMs ?? GROUP_MODEL_CONFIRM_LIMIT_MS) : 0;
      let limitHit = false;
      const limitTimer = groupLimit > 0 ? setTimeout(() => { limitHit = true; controller.abort(); }, groupLimit) : null;
      limitTimer?.unref?.();
      try { options.onModelConfirmationWait?.(); } catch { /* 只是展示 */ }
      try {
        await awaitCodeAgentSubmission(confirm(sid, error, { clientSubmissionId: options.clientSubmissionId, workflowMessageId: options.workflowMessageId, signal: controller.signal, shouldSubmit: valid }), options);
        if (limitHit) throw modelConfirmTimeoutError(groupLimit);
        assertCodeAgentSubmission(options);
        if (!valid()) throw Object.assign(new Error('会话或派工已取消，本条消息未发送。'), { stopped: true, notSent: true });
      } catch (waitError) {
        if (limitHit) throw modelConfirmTimeoutError(groupLimit);
        throw waitError;
      } finally {
        clearInterval(poll); if (limitTimer) clearTimeout(limitTimer);
        ticket.active = false; ticket.modelPending = false; ticket.cancelModel = null;
      }
    }
  }
}

function modelConfirmTimeoutError(limitMs) {
  return Object.assign(new Error(`等你确认模型超过 ${Math.round(limitMs / 60000)} 分钟，这条没有发出：点「打开 CLI」选好模型，再点「重试」。`),
    { notSent: true, code: 'model_confirmation_timeout', reason: 'model_confirmation_timeout' });
}

function cancelPendingModelSubmissions(sid) {
  for (const ticket of codeAgentSubmissions.get(sid) || []) {
    if (!ticket.modelWaited) continue;
    ticket.cancelled = true; ticket.cancelModel?.();
    try { ticket.endPaste?.(); } catch { /* old PTY may have already exited */ }
    ticket.stop();
  }
  for (const record of modelSubmissionResults.get(_deps?.sessionManager)?.get(sid)?.values() || []) {
    record.invalidated = true; record.execution = null;
  }
}

async function sendToPtyAttempt(sid, prompt, kind, options = {}, submission = null) {
  const ticket = isCodeAgentKind(kind) ? { cancelled: false, submitted: false, onHandoff: () => { if (submission) submission.handedOff = true; } } : null;
  const abortSubmission = () => { ticket.cancelled = true; ticket.cancelModel?.(); ticket.endPaste?.(); ticket.stop(); };
  if (ticket) {
    ticket.stopped = new Promise(resolve => { ticket.stop = resolve; });
    ticket.finished = new Promise(resolve => { ticket.finish = resolve; });
    if (!codeAgentSubmissions.has(sid)) codeAgentSubmissions.set(sid, new Set());
    codeAgentSubmissions.get(sid).add(ticket);
    options = { ...options, codeagentSubmission: ticket };
    options.submissionSignal?.addEventListener('abort', abortSubmission, { once: true });
    if (options.submissionSignal?.aborted) abortSubmission();
  }
  try {
  assertCodeAgentSubmission(options);
  // CodeAgent 新会话启动后先在 /model 菜单里选好模型（core/codeagent-model-picker.js），再发第一条，
  // 否则第一轮还是 CLI 的默认模型。选模型自己发的 /model 带 codeagentModelPick，不等自己。
  // 没有在选模型时不能多等一拍：下面「同步进入第一次提交」的约定要求同一拍里就登记（关会话能取消它）。
  const picker = require('./codeagent-model-picker');
  if (!options.codeagentModelPick && picker.isPicking(sid)) {
    try { await awaitCodeAgentSubmission(picker.waitForPick(sid), options); }
    catch (error) {
      if (!(error.modelMenuClosed && !picker.isPicking(sid)
          && _deps.sessionManager.getSession(sid)?.codeagentModelPick && typeof _deps.confirmSessionModel === 'function')) throw error;
      // A closed failed menu is a model pause, so keep this exact send pending.
    }
  }
  if (isCodeAgentKind(kind) && !options.codeagentModelPick && typeof _deps.sessionManager.ensureSessionModelReady === 'function'
      && !String(prompt).trimStart().startsWith('/model')) {
    // 上次没认出的菜单可能还开着：先看一眼，还在就不发。没有这种记录时不多等一拍。
    if (picker.hasSuspectMenu?.(sid)) await awaitCodeAgentSubmission(picker.assertMenuClosed(_deps.sessionManager, sid), options);
    try { await awaitCodeAgentSubmission(ensureModelBeforeSubmission(sid, options, ticket, submission), options); }
    catch (error) {
      if (error.stopped || error.code === 'codeagent-stop-requested') return {
        ok: false, stopped: true, notSent: true, sendStatus: 'stopped', enterAttempts: 0,
        code: error.code, message: error.message,
      };
      throw error;
    }
  }
  // Resolve the account barrier before joining the submission queue: a swap
  // may itself wait for all already queued submissions to settle.
  const accountSwitch = [_deps.sessionManager.claudeAccountSwitch, _deps.sessionManager.codexAccountSwitch]
    .find(controller => controller?.manages(sid));
  if (options.codexAccountProbe && (prompt !== '/status' || accountSwitch !== _deps.sessionManager.codexAccountSwitch || !accountSwitch))
    throw Object.assign(new Error('恢复检查只允许已登记会话的本地状态命令'),{notSent:true});
  const releaseAccount = accountSwitch ? await accountSwitch.beginSubmission(sid, options) : null;
  // A credential renewal can be awaiting this probe from inside the current
  // queue slot. The controller has verified its pending restart and attempt;
  // no user paste has started yet, so the local probe must run in that slot.
  if (options.codexAccountProbe) {
    let receipt;
    try { receipt = await sendToPtyImpl(sid,prompt,kind,options); return receipt; }
    catch (error) { receipt = error?.notSent ? {notSent:true} : null; throw error; }
    finally { releaseAccount?.(receipt); }
  }
  // Serialize submission, not the model's answer. Workflow dispatch and user
  // interjections share this boundary so their paste chunks cannot interleave.
  const previous=promptSubmissionQueues.get(sid);
  // Enter the first submission synchronously so native cancellation registers
  // its intent before a caller can close the session in this same tick.
  const submit = () => {
    const start = () => {
      if (submission) submission.dispatched = true;
      if (ticket) ticket.active = true;
      const prepared = releaseAccount?.started?.();
      return prepared?.then ? prepared.then(() => sendToPtyImpl(sid,prompt,kind,options))
        : sendToPtyImpl(sid,prompt,kind,options);
    };
    const stop = ticket && codeAgentStops.get(sid);
    return stop ? stop.catch(() => {}).then(start) : start();
  };
  const task=previous ? previous.catch(()=>{}).then(submit) : submit();
  promptSubmissionQueues.set(sid,task);
  let receipt;
  try {
    receipt = await task;
    if (ticket?.modelWaited) assertCodeAgentSubmission(options);
    if (isCodeAgentKind(kind) && receipt?.ok && !receipt.notSent && !receipt.unconfirmed
        && !['stuck', 'content-mismatch', 'rejected', 'stopped'].includes(receipt.sendStatus) && !options.codeagentModelPick) {
      require('./codeagent-input-guard').codeAgentInputGuard(_deps.sessionManager)
        .remember(sid, options.originalPrompt ?? prompt, options.codeagentSkill);
    }
    return receipt;
  }
  catch (error) {
    if (error?.code === 'codeagent-stop-requested') {
      receipt = { ok: !ticket.modelWaited, stopped: true, sendStatus: 'stopped', notSent: !ticket.submitted,
        ...(ticket.modelWaited && ticket.submitted ? { unconfirmed: true } : {}),
        enterAttempts: ticket.submitted ? 1 : 0, message: '已停止' };
      if (ticket.submitted && (!ticket.modelWaited || require('./session-model-pin').sameSessionExecution(ticket.execution, _deps.sessionManager, sid))) require('./codeagent-input-guard').codeAgentInputGuard(_deps.sessionManager)
        .remember(sid, options.originalPrompt ?? prompt, options.codeagentSkill);
      return receipt;
    }
    receipt = error?.notSent ? {notSent:true} : null; throw error;
  }
  finally {
    if (ticket) ticket.active = false;
    if(promptSubmissionQueues.get(sid)===task)promptSubmissionQueues.delete(sid);
    releaseAccount?.(receipt);
  }
  } finally {
    if (ticket) {
      options.submissionSignal?.removeEventListener('abort', abortSubmission);
      ticket.finish();
      const pending = codeAgentSubmissions.get(sid);
      pending?.delete(ticket);
      if (!pending?.size) codeAgentSubmissions.delete(sid);
    }
  }
}
async function codeAgentInputAction(sid, action, options = {}) {
  if (action === 'stop') {
    if (codeAgentStops.has(sid)) return codeAgentStops.get(sid);
    const pendingTickets = [...(codeAgentSubmissions.get(sid) || [])];
    const pendingStopped = pendingTickets.some(ticket => ticket.modelWaited && !ticket.submitted);
    if (pendingStopped) cancelPendingModelSubmissions(sid);
    // Still inspect the screen: a missing/late hook cannot prove an older turn
    // is idle. Cancelling the queued message does not replace stopping that turn.
    // Stop is a key action, not a submission. Never wait for readiness or an
    // acknowledgement. Prevent the old sender from typing/recovering Enter later.
    const previous = promptSubmissionQueues.get(sid);
    let stoppedTicket;
    const guard = require('./codeagent-input-guard').codeAgentInputGuard(_deps.sessionManager);
    const task = guard
      .stop(sid, { ...options, queuePending: !!previous, cancelPending() {
        const ticket = [...(codeAgentSubmissions.get(sid) || [])].find(item => item.active && !item.submitted && !item.cancelled);
        if (!ticket) return false;
        stoppedTicket = ticket;
        ticket.cancelled = true; ticket.cancelModel?.(); ticket.endPaste?.(); ticket.stop();
        return true;
      }, beforeEsc() {
        const ticket = [...(codeAgentSubmissions.get(sid) || [])].find(item => item.active && !item.cancelled);
        stoppedTicket = ticket;
        if (ticket) { ticket.cancelled = true; ticket.cancelModel?.(); ticket.endPaste?.(); ticket.stop(); }
      } }).then(async result => {
        if (!result.ok) return pendingStopped ? { ...result, pendingStopped: true, message: `待发消息已取消；${result.message || '请核对当前回合状态'}` } : result;
        // Esc bypasses the sender; editing waits until the cancelled writer is
        // settled so Ctrl+U cannot interleave with a pending paste chunk.
        await stoppedTicket?.finished;
        // 按 Esc 打断后 CodeAgent 往往不发收尾钩子，回合标记会一直留在「在跑」，清残留时两次 Esc 被当成会打断回合而跳过（#1419）。
        // 停止已确认，这里把回合记成中止；屏幕上若仍有 Running 行，清残留照样不按 Esc。
        // 停止结果说这条其实没发出去（notSent）时没有回合可收，不动回合标记（#1430 P2）。
        if (!result.notSent) try { _deps.sessionManager.noteAgentTurnFinished?.(sid, { abortedAt: Date.now(), message: 'codeagent-stop' }); } catch { /* 只影响清残留走哪条路 */ }
        const latest = await guard.inspect(sid);
        const cleared = latest.input ? await guard.clear(sid, latest.input.token)
          : { ok: !latest.readFailed };
        return { ...result, cleared: cleared.ok, ...(pendingStopped ? { pendingStopped: true } : {}), notSent: stoppedTicket ? !stoppedTicket.submitted : pendingStopped };
      });
    codeAgentStops.set(sid, task);
    const release = () => { if (codeAgentStops.get(sid) === task) codeAgentStops.delete(sid); };
    task.then(release, release);
    // Future edits/clears still wait for the old writer and the stop observation.
    const barrier = Promise.allSettled([previous, task]);
    promptSubmissionQueues.set(sid, barrier);
    barrier.then(() => { if (promptSubmissionQueues.get(sid) === barrier) promptSubmissionQueues.delete(sid); });
    return task;
  }
  const run = () => {
    const guard = require('./codeagent-input-guard').codeAgentInputGuard(_deps.sessionManager);
    if (action === 'clear') return guard.clear(sid, options.token);
    if (action === 'check') return guard.check(sid, options);
    return guard.inspect(sid);
  };
  const previous = promptSubmissionQueues.get(sid);
  const task = previous ? previous.catch(() => {}).then(run) : run();
  promptSubmissionQueues.set(sid, task);
  try { return await task; }
  finally { if (promptSubmissionQueues.get(sid) === task) promptSubmissionQueues.delete(sid); }
}

async function checkCodeAgentPromptTarget(manager, sid, options) {
  try { await require('./codeagent-model-picker').beforePrompt(manager, sid, options); }
  catch (error) {
    if (error.code !== 'codeagent-input-check-failed') throw error;
    // Reading a screen is diagnostic, not a new failure/retry policy for sends.
    require('./codeagent-input-guard').codeAgentInputGuard(manager).diagnose('input-read-failed');
  }
}
async function openCodeAgentCommands(sid) {
  const { sessionManager } = _deps;
  const run = async () => {
    const checkSession = () => {
      const session = sessionManager.getSession(sid);
      if (!session || !isCodeAgentKind(session.kind)) throw new Error('当前会话不是可用的 CodeAgent 会话');
      if (session.status === 'waiting' || ['starting', 'running', 'waiting'].includes(require('./session-runtime-truth').getSessionRuntimeTruth(session).state)) throw new Error('请等当前回答或交互结束后再打开内置命令');
      return session;
    };
    checkSession();
    const picker = require('./codeagent-model-picker');
    if (picker.isPicking(sid)) throw new Error('请等模型选择完成后再打开内置命令');
    const screen = await picker.openSessionScreen(sessionManager, sid);
    try {
      const lines = await screen.lines();
      const session = checkSession();
      const inputState = codeAgentInputState(lines, '');
      const blocked = require('./group-chat-cli-ready-detector').BLOCKERS.codeagent.some(re => re.test(lines.join('\n')));
      if (blocked || classifyTerminalRuntime(session.kind, lines).state === RUNTIME_RUNNING || !picker.promptInputAvailable(lines)
        || !(inputState === 'empty' || inputState === 'unknown' && picker.promptInputReady(lines))) {
        throw new Error('终端输入行已有内容或尚未确认空白，请先在终端处理');
      }
      sessionManager.writeToSession(sid, '/');
      return { ok: true, mode: 'command-list' };
    } finally { screen.dispose(); }
  };
  const previous = promptSubmissionQueues.get(sid);
  const task = previous ? previous.catch(() => {}).then(run) : run();
  promptSubmissionQueues.set(sid, task);
  try { return await task; }
  finally { if (promptSubmissionQueues.get(sid) === task) promptSubmissionQueues.delete(sid); }
}

// End the durable model-gate not-sent proof at the physical adapter/PTY
// handoff, never merely when the user clicks a model in the confirmation UI.
function notifySubmissionHandoff(sid, kind, options) {
  const ticket = options.codeagentSubmission;
  if (!isCodeAgentKind(kind) || options.codeagentModelPick || ticket?.handoffNotified) return;
  assertCodeAgentSubmission(options);
  if (options.shouldSubmit && !options.shouldSubmit()) throw Object.assign(new Error('任务已停止，原消息未写入'), { stopped: true, notSent: true });
  try { if (options.clientSubmissionId) _deps.sessionManager.emit?.('session-submission-handoff', { sessionId: sid, clientSubmissionId: options.clientSubmissionId }); }
  catch (error) { throw Object.assign(error, { stopped: error.retryableBeforeHandoff !== true, notSent: true }); }
  if (ticket) { ticket.handoffNotified = true; ticket.onHandoff?.(); }
  options.onSubmissionHandoff?.();
}

async function sendToPtyImpl(sid, prompt, kind, options = {}) {
  assertCodeAgentSubmission(options);
  if(options.shouldSubmit && !options.shouldSubmit())return {ok:false,stopped:true,notSent:true,reason:'派工已暂停或取消，本条未发送'};
  if (require('./session-speed').pendingSpeedSwitches.has(sid) && !options.localCommandObserver) {
    throw new Error('正在确认当前会话的速度设置，请完成后再发送');
  }
  const { sessionManager } = _deps;
  if (sessionManager.restartPending) throw Object.assign(new Error('Hub 正在重启，未发送新任务'), {notSent:true});
  // Hub 附带块都加在正文前面，后加的排在最前：先套工作区规则，再套「规则」页的通用规则，
  // 发出去依次是 通用规则 → 工作区规则 → 梦境索引（入口处已加）→ 用户正文，越稳定的越靠前。
  // 各自留回执，换版或压缩后补发。
  if (!options.workspaceRulesPrepared && sessionManager.memoryService?.withWorkspaceRules) {
    return sessionManager.memoryService.withWorkspaceRules(sid,prompt,kind,options,
      text=>sendToPtyImpl(sid,text,kind,{...options,workspaceRulesPrepared:true}));
  }
  if (!options.hubRulesPrepared && sessionManager.memoryService?.withHubRules) {
    return sessionManager.memoryService.withHubRules(sid,prompt,kind,options,
      text=>sendToPtyImpl(sid,text,kind,{...options,hubRulesPrepared:true}));
  }
  // Token Plan 额度已用完时，套餐会话先改走 DeepSeek API 再发（重启后是新的会话对象）。
  if (sessionManager.tokenPlanFallback && (sessionManager.getNativeSession?.(sid)
      || require('./deepseek-claude-profile').isDeepSeekClaudeKind(sessionManager.getSession?.(sid)?.kind))) {
    await sessionManager.tokenPlanFallback.beforeSend(sid);
  }
  const native = (sessionManager.getNativeSession?.(sid) || sessionManager.getNativeCodex?.(sid));
  const session = sessionManager.getSession?.(sid);
  const nativeClaude = !native && session?.channel !== 'pty' && sessionManager.getNativeClaude?.(sid);
  if (options.shouldSubmit && !options.shouldSubmit()) {
    return { ok: false, stopped: true, notSent: true, reason: '本条已取消，消息未发出' };
  }
  if (options.metadata?.attemptId) _deps.onGroupMemberRetryHandoff?.(options.metadata, sid, session, native);
  if (options.groupAnswer && _deps.prepareGroupAnswer) {
    const prepared = _deps.prepareGroupAnswer(options.groupAnswer, sid, prompt, session, native || nativeClaude,
      options.serveFallbackRetried === true);
    if (!prepared) return { ok: false, notSent: true, reason: '本轮已撤回，消息未发出' };
    prompt = prepared.prompt;
  }
  if (native) {
    const groupCard = !!options.metadata?.attemptId && isAcpCard(session);
    if (groupCard) {
      options = { ...options, requireTranscriptIdentity: true };
    }
    notifySubmissionHandoff(sid, kind, options);
    const clientSubmissionId = options.clientSubmissionId || options.submissionReceipt?.clientSubmissionId;
    try {
      return await native.send(prompt, { ...options, clientSubmissionId });
    } catch (error) {
      const active = native.active;
      const turnId = groupCard && clientSubmissionId && !error?.notSent && (activeUnknownCardTurn(native, clientSubmissionId)
        || (native.groupRecoveryPending && active?.id === clientSubmissionId ? active.turnId : null));
      if (!turnId) throw error;
      return { ok: true, sendStatus: 'recovering', mode: 'acp', clientSubmissionId, turnId, threadId: native.threadId };
    }
  }
  // 原生 Codex 断了连接时不能退回 PTY 粘贴；PTY Codex 正常走下面的提交闭环。
  if (session && session.runtimeBackend === 'codex-app-server') {
    throw new Error('Codex 原生连接不可用，消息未发送');
  }
  if (nativeClaude) {
    // Slash commands are a command channel, not a prompt: the driver reports the
    // engine's own output so the composer can show the result.
    const literal = options.literal === true && !!sessionManager.isChannelManaged?.(sid);
    if (String(prompt).trimStart().startsWith('/') && !(options.attachments || []).length && !literal) {
      // 「/plan off」会把结构化 Claude 切回默认档：受约束会话（组队成员、群聊、来访、专用会话）不许经命令放宽权限，
      // 与输入框「权限」选择框同一套判断（core/session-permission-switch.js）。「/plan」是收紧，照常放行。
      if (/^\/plan\s+off\s*$/i.test(String(prompt).trim())) {
        const guard = require('./session-permission-switch').guardReason(session, { isMember: s => require('./workspace-guard').isMember(s, sid) });
        if (guard) throw Object.assign(new Error(guard), { notSent: true });
      }
      return nativeClaude.slash(prompt, options);
    }
    // core/claude-group-interruption.js），这条才能真正送达；否则 submit 直接拒（CLAUDE_SUBMISSION_UNKNOWN），重发又落回「待核对」。
    // 旧进程还活着（只是确认超时）时不解锁，submit 照旧拒收，不会排进同一个进程执行两遍。
    if (options.metadata?.attemptId && nativeClaude.unreconciled) {
      const unblocked = await require('./claude-group-interruption').unblockForSend(nativeClaude, { onWaiting: options.onClaudeRecovering });
      if (unblocked.error) throw Object.assign(new Error('Claude 后台还没恢复，消息未发出：' + unblocked.error), { notSent: true });
    }
    const { claudeNativeReceipt } = require('./claude-native-binding');
    return claudeNativeReceipt(await nativeClaude.submit(prompt, options));
  }
  if (sessionManager.getSession?.(sid)?.runtimeBackend === 'claude-stream-json') {
    throw new Error('Claude 原生连接不可用，消息未发送');
  }
  const alreadySubmitted = () => ({ ok: options.submissionReceipt?.status !== 'content-mismatch',
    sendStatus: options.submissionReceipt?.status === 'content-mismatch' ? 'content-mismatch' : 'ok', enterAttempts: 0,
    acknowledgementSource: options.submissionReceipt?.acknowledgement?.source || 'prompt-submitted' });
  if (options.submissionReceipt?.resolved) return alreadySubmitted();
  const requireReady = options.requireReady !== false;
  kind = resolveRuntimeKind(sessionManager, sid, kind);
  // 只认 Codex 本身（DeepSeek 等借 Codex 外壳的会话不在此列，复审 72fe68f74 P2-A）。
  if (/^codex(?:-resume)?$/.test(String(kind || '')) && await codexLoginScreen(sessionManager.getSessionBuffer?.(sid))) {
    await logStartupBlock(sid, CODEX_LOGIN_PROMPT, sessionManager.getSessionBuffer(sid) || '');
    const who = sessionManager.getSession?.(sid)?.meetingId ? '这位成员的' : '这个会话的';
    throw Object.assign(new Error(`${who} Codex 需要重新登录，这条消息未发送：请点「打开 CLI」按提示登录，登录好后再重发这条。`),
      { notSent: true, code: CODEX_LOGIN_PROMPT });
  }
  // ready 缓存只证明 CLI 曾经启动，不能证明现在仍是聊天输入框。
  // 检查放在提交队列内，避免另一条排队消息/模型失败在入队后改变输入目标。
  if (isCodeAgentKind(kind) && !options.codeagentModelPick) {
    // 启动前屏幕可能还没画完，先拦明确菜单/pending；真正写正文前再要求
    // 当前普通输入区的正向证据，不能把这里的早期检查当作持久许可。
    const input = await require('./codeagent-input-guard').codeAgentInputGuard(sessionManager).check(sid, { preserveInput: options.preserveInput === true, allowUnready: requireReady });
    if (!input.ok) return input;
    await checkCodeAgentPromptTarget(sessionManager, sid, { allowUnready: true });
  }
  const FAST_PATH_QUIET_MS = 250;       // 连续 250ms 无 PTY 数据 → 视为 paste 接收完
  const FAST_PATH_MAX_WAIT_MS = 3000;   // 上限：极大 prompt 也不无限等
  const FAST_PATH_POLL_MS = 50;
  const ENTER_RETRY_TRIES = 3;          // legacy 非协议路径的有界提交兜底
  const ENTER_RETRY_GAP_MS = 150;       // 兜底 \r 之间间隔
  const POST_ENTER_VERIFY_MS = 500;     // 提交后再观察一次活性，确认没卡
  // bug A 修复（2026-05-03 maintainer）：turn 间 race condition
  //   stop_hook / stop_reason 触发时 Claude 逻辑层已结束本轮，但 PTY 终端
  //   仍在异步喷收尾字符（清 spinner / 重画 prompt /TUI 装饰）。Hub 立刻 type
  //   下一轮 prompt 会撞上 PTY 余响，prompt 被 throbbing 状态吃掉、单个 \r
  //   不触发提交 → sub 表面"sent"但 jsonl 没收到 user msg → 5min 硬超时
  //   才标 absent。修：写 prompt 前等 PTY 真正静默 N ms。
  const PRE_PROMPT_QUIET_MS = 1500;     // 至少 1.5s PTY 无新字符
  const PRE_PROMPT_MAX_WAIT_MS = 8000;  // 上限：避免持续 spinner 死等

  // 普通会话的第一条（2026-09-25 真机实测）：CLI 刚画出提示符、输入还没真正就绪时粘贴，
  //   Codex 只收到最后一个字，Claude 整条丢失。requireReady=false 的调用方也要在
  //   **第一次**发送前等一次就绪；最多 20s，超时照旧发送并留痕（闭环会把没提交如实报 stuck）。
  //   只对刚启动一分钟内的会话生效：早已在跑的会话，输入框就摆在用户面前，不能再让人干等。
  const createdAt = Number(sessionManager.getSession?.(sid)?.createdAt) || 0;
  const freshlySpawned = createdAt > 0 && Date.now() - createdAt < 60000;
  // 等了 20 秒没认出就绪、照发的首句：只认 CLI 亲口回报的开工（提交 hook / 会话记录），不认「屏幕在跑 + 输入框空」这类间接证据。
  // 2026-11-29 黄区 A/B（151，10 次里 1 次、冒烟 1 次里 1 次）：CLI 还在启动，粘贴被吞，输入框空着、启动画面在动，
  // 被当成已送达，首句没进 CodeAgent 的记录，240 秒没回答。没确认就按「没发出」退回输入框并提示，不能静默丢掉。
  // 用户在选模型时点了「现在就发」、只凭画面判为就绪的首条，同样只认 CLI 回报。
  let firstPromptUnready = isCodeAgentKind(kind) && !options.codeagentModelPick && require('./codeagent-model-picker').takeReadyByLook?.(sid) === true;
  if (!requireReady && freshlySpawned && !sessionManager.getGroupChatReady(sid)
      && (isClaudeFamily(kind) || isCodexCliKind(kind) || isAntigravityKind(kind) || isQwenKind(kind)) && _deps.cliReadyDetector) {
    const firstReady = await noticeWaitingReady(waitCliReady(sid, kind, Number(_deps.firstPromptReadyMs) || 20000, options), options);
    // 等的时候被停了：不发（就绪了也不再往终端里贴已停止的问题）。
    if (sendCancelled(options)) return { ...CANCELLED_BEFORE_SEND };
    if (firstReady) sessionManager.setGroupChatReady(sid, true);
    else {
      const readyKind = isCodexCliKind(kind) ? 'codex' : isCodeAgentKind(kind) ? 'codeagent' : isAntigravityKind(kind) ? 'gemini' : isQwenKind(kind) ? 'qwen' : 'claude';
      // 选择框还挂着时粘贴会被吞掉，回车还会替用户选默认项：宁可不发，也不能替人做选择。
      if (_deps.cliReadyDetector.isChoiceDialogVisible?.(readyKind, sessionManager.getSessionBuffer(sid) || '')) {
        await logStartupBlock(sid, 'cli-choice-pending', sessionManager.getSessionBuffer(sid) || '');
        throw Object.assign(new Error('CLI 正在等你在终端里做选择（例如启动提示），消息未发送；处理完后再发送'),
          { notSent: true, code: 'cli-choice-pending' });
      }
      console.warn(`[group-chat] ${kind}(${sid.slice(0, 8)}) first prompt: CLI ready markers not seen in 20s; sending anyway`);
      firstPromptUnready = true;
    }
  }

  // 冷启动：仅首次或 ready 被重置后（requireReady=false 的调用方整段跳过）
  if (requireReady && !sessionManager.getGroupChatReady(sid)) {
    const ready = await awaitCodeAgentSubmission(noticeWaitingReady(waitCliReady(sid, kind, 60000, options), options), options);
    if (sendCancelled(options)) return { ...CANCELLED_BEFORE_SEND };
    // CLI 完全没启动 → prompt 都没写，可以正当放弃
    if (!ready && options && options.kimiTrustBlocked) {
      await logStartupBlock(sid, 'kimi-trust-pending', sessionManager.getSessionBuffer(sid) || '');
      return { ok: false, notSent: true, sendStatus: 'rejected', error: 'kimi-trust-pending', code: 'kimi-trust-pending', reason: KIMI_TRUST_MESSAGE, message: KIMI_TRUST_MESSAGE };
    }
    if (!ready) {
      const buf = sessionManager.getSessionBuffer(sid) || '';
      console.warn(`[group-chat] cli not ready for ${kind}(${sid.slice(0, 8)}) after 60s; bufLen=${buf.length}; tail=${JSON.stringify(buf.slice(-160))}`);
      await logStartupBlock(sid, 'cli-not-ready', buf);
      const terminalLastLine = require('./env-check').sanitize(stripAnsi(buf).split(/[\r\n]+/).map(line => line.trim()).filter(Boolean).pop() || '').slice(-240);
      const screenFile = require('./cli-start-timeout-dump').dumpStartTimeout({ sid, kind, buf, waitedMs: 60000 });
      return {ok:false,notSent:true,sendStatus:'rejected',error:'cli-not-ready',terminalLastLine,screenFile,
        message:'会话还没就绪（可能在等登录或确认），本条消息未发送；请打开助理会话处理。' + (screenFile ? `终端最后一屏已存：${screenFile}` : '')};
    }
    sessionManager.setGroupChatReady(sid, true);
  }

  // The TUI can exit after readiness was cached (for example a failed resume).
  // A normal card prompt must never become a PowerShell command.
  if (require('./ai-kinds').isAiKind(String(kind).replace(/-resume$/, ''))
      && detectHostShellTakeover(sessionManager.getSessionBuffer(sid) || '')) {
    sessionManager.setGroupChatReady(sid, false);
    // 终端停在「找不到命令」上时直说缺哪个程序（反馈 08441c2e）：文案对上已知问题 cli-missing，提示里带一键安装。
    const exitBuffer = sessionManager.getSessionBuffer(sid) || '';
    const missing = detectMissingCliCommand(sessionManager.getSessionBuffer(sid) || '');
    const missingName = { claude:'Claude Code', codex:'Codex', codeagent:'CodeAgent', gemini:'Gemini CLI', kimi:'Kimi Code' }[missing];
    // 退出原因（2026-11-20 根因调查）：12 个「已退出」事件里 3 个缺终端证据。带上终端最后几行（脱敏）给提示和一键反馈，屏幕尾部同时记进启动阻塞日志。
    const terminalTail = terminalTailLines(exitBuffer);
    await logStartupBlock(sid, 'cli-exited', exitBuffer);
    throw Object.assign(new Error(missingName
      ? `未找到 ${missingName} CLI：终端里「${missing}」无法识别，CLI 没有启动，消息未发送`
      : 'CLI 已退出到系统终端，消息未发送；请先重启会话'),
      { notSent:true, code:'cli-exited', ...(missing ? { missingCli: missing } : {}), ...(terminalTail.length ? { terminalTail } : {}) });
  }

  if ((options.restartContinuation || sessionManager.restartContinuationSessions?.has(sid)) && ['kimi','kimi-resume','deepseek','deepseek-resume'].includes(kind)) {
    const receipt=require('./hub-restart-legacy').observeLegacyPrompt(_deps.transcriptTap,sid,prompt,
      20000+Math.ceil(String(prompt).length/2048)*12+computeSettleMs(String(prompt).length));
    const record=result=>{
      if(result.ok){
        sessionManager.restartContinuationReceipts ||= new Map();
        sessionManager.restartContinuationReceipts.set(sid,{id:options.clientSubmissionId || require('crypto').randomUUID(),status:'accepted'});
      }
      return result;
    };
    try {
      const baselineMarker=snapshotPasteMarker(sessionManager,sid);
      const text=String(prompt);
      if(isCodexCliKind(kind)||isKimiKind(kind))await writeBracketedPaste(sessionManager,sid,text);
      else for(let offset=0;offset<text.length;offset+=2048){
        sessionManager.writeToSession(sid,text.slice(offset,offset+2048));
        await new Promise(resolve=>setTimeout(resolve,12));
      }
      require('./codex-pty-input').flushCodexPasteInput(sessionManager,sid,kind,text);
      await waitForPasteSettled({sessionManager,sid,settleMs:computeSettleMs(text.length),baselineMarker});
      writeSubmitSignal(sessionManager,sid,kind,0);
      const first=await receipt.wait(7000);
      if(first)return record(first);
      if(!receipt.confirmed)writeSubmitSignal(sessionManager,sid,kind,1);
      return record(await receipt.promise);
    } finally {receipt.dispose();sessionManager.restartContinuationSessions?.delete(sid);}
  }

  // ===========================================================================
  // 1A fast-path：claude family 走 xterm bracketed paste，跳过 PRE_PROMPT_QUIET
  // / paste-detect 静默等待（最多省 4-5s）。
  //   旧主路径用 timing 探测（PTY 静默 1.5s + paste-detect 静默 250ms）来近似
  //   "CLI paste 缓冲已收完"，但 Ink TUI 持续重渲染（spinner/cursor blink）让静默
  //   信号失真，timing 经常上限超时硬冲、\r 被吃掉、prompt 留输入框没提交。
  //   bracketed paste markers 是显式协议，CLI 一看到 BP_END 就明确"粘贴结束"，
  //   无需任何 timing 探测。claude family 实测稳定通过。
  //   2026-06-18 maintainer 实测：codex 0.137 也已支持 BP 协议（BP 包裹中文立即提交、不进
  //     [Pasted Content] 粘贴态、不卡输入框）→ codex 改走此 fast-path，一并解决"卡输入框
  //     未提交"(Bug B) + "中文走 .md 文件中转嵌入"(Bug C：BP 直接发中文，不再经 writePromptToSession)。
  //   2026-10-12：gemini 已换成 Antigravity CLI（agy 1.3.3），实测 BP 包裹的多行中文完整留在输入框、
  //     单个 \r 提交，开工确认来自 PreInvocation hook → 同走此 fast-path。
  if (isClaudeFamily(kind) || isCodexCliKind(kind) || isAntigravityKind(kind)) {
    // Capture the provider lifecycle cursor before typing.  Claude
    // UserPromptSubmit and Codex task_started are the same authoritative
    // "agent really began work" signal that drives ordinary-session status.
    const turnStart = options.submissionReceipt || observeAgentTurnStart(sessionManager, sid, kind);
    const livePtyObserver = createLivePtyRuntimeObserver(sessionManager, sid, kind);
    let modelPickerScreen = null, commandScreen = null;
    try {
    const modelCommand = require('./cli-model-command').modelCommandType(kind, String(prompt || ''));
    // Proxy Claude can ask to confirm a custom model in a dialog at the bottom
    // of the real terminal. A fixed 120x30 probe can lose that dialog entirely.
    const proxyClaudeModelCommand = modelCommand === 'claude-inline' && session?.companyRoute === 'proxy';
    if (modelCommand === 'codeagent-picker' || proxyClaudeModelCommand) {
      try { modelPickerScreen = await require('./codeagent-model-picker').openSessionScreen(sessionManager, sid); }
      catch (error) {
        throw Object.assign(new Error(`无法读取 ${proxyClaudeModelCommand ? 'Claude' : 'CodeAgent'} 模型菜单，本条命令未发送：${error?.message || String(error)}`), { notSent: true });
      }
    }
    // 打开菜单或只在终端里看结果的命令：没有开工回报，靠画面确认（core/codeagent-command-outcome.js）。读不到画面时照旧发一次，但只说「没确认执行」，绝不报成功。
    const interactiveCommand = isCodeAgentKind(kind) && (require('./codeagent-command-policy').isSkillsMenuCommand(kind, String(prompt || ''))
      || /^\s*\/welink(?:-access)?\s*$/i.test(String(prompt || '')) || options.codeagentInteractiveCommand === true && /^\s*\/\S+/.test(String(prompt || '')));
    const outcomes = interactiveCommand ? require('./codeagent-command-outcome') : null;
    let commandBefore = '', commandBox = null;
    if (interactiveCommand) {
      try { commandScreen = await require('./codeagent-model-picker').openSessionScreen(sessionManager, sid); }
      catch { commandScreen = null; }
    }
    const codexBusyBaseline = isCodexCliKind(kind) && /^\s*\//.test(String(prompt || ''))
      ? await visibleBusyRejections(livePtyObserver) : 0;
    const codexThreadSwitch = isCodexCliKind(kind) && CODEX_THREAD_SWITCH_COMMAND_RE.test(String(prompt || ''));
    const codexSidBefore = codexThreadSwitch ? (sessionManager.getSession?.(sid)?.codexSid || null) : null;
    const outputMarkBefore = typeof sessionManager.getSessionOutputMark === 'function' ? sessionManager.getSessionOutputMark(sid) : 0;
    if (options.submissionReceipt?.resolved) return alreadySubmitted();
    // The native editor replaces the entire draft and preserves multi-line
    // content. Do not clear first: a failed editor handoff must keep the draft.
    // CodeAgent 的「Bypass Permissions mode」警告框不在这里拒发：下面的 codeAgentInputGuard.check 会按会话权限档替用户选「Yes, I accept」
    // 或拒发（rsi-c）；这里先拦就永远走不到那一步，Hub 重启后恢复、框晚出现的会话会一直「未发送」。
    // WeLink 连接页的首次菜单长得和选择题一样（窄屏或右侧栏没有更新提示时）：按连接页退回，组队才不会当成卡死去重启成员。
    let welinkMenu = false;
    const menu = await visibleChoiceMenu(sessionManager, sid, { skip: isCodeAgentKind(kind)
      ? lines => { welinkMenu = require('./welink-native/link-detector').isWelinkMenu(lines); return !!require('./claude-trust-dialog.js').detectBypassWarningInLines(lines); } : null });
    if (menu && isCodeAgentKind(kind) && (welinkMenu || await sessionManager.welinkAtPage?.(sid))) return require('./codeagent-input-guard').welinkPageRefusal();
    if (menu) {
      await logStartupBlock(sid, 'cli-choice-pending', sessionManager.getSessionBuffer(sid) || '');
      const what = menu.kind === 'permission' ? '权限确认' : '选择题';
      throw Object.assign(new Error(`终端里有一个${what}在等你选（${String(menu.question || '').slice(0, 60)}），这条消息未发送：`
        + '现在发，回车会替你选中高亮的那一项。请先在终端里选好，再重发这条。'), { notSent: true, code: 'cli-choice-pending', choiceKind: menu.kind });
    }
    // 已经粘贴、还没回车时被停：清掉输入框里残留的原文，免得手动按回车又发出去。
    const clearPasted = async () => {
      try {
        if (isCodexCliKind(kind)) return await clearCodexInputLine(sessionManager, sid, kind);
        const guard = isCodeAgentKind(kind) && require('./codeagent-input-guard').codeAgentInputGuard(sessionManager);
        const latest = guard ? await guard.inspect(sid) : null;
        return latest && latest.input ? !!(await guard.clear(sid, latest.input.token))?.ok : !!latest && !latest.readFailed;
      } catch { return false; }
    };
    if (sendCancelled(options)) return { ...CANCELLED_BEFORE_SEND }; // 编辑器载入会直接改输入框，先问一次
    const usedCodexEditorInput = isCodexCliKind(kind)
      && await sessionManager.tryLoadCodexEditorInput?.(sid, prompt, { attachments: options.attachments || [] });
    if (!usedCodexEditorInput) await clearCodexInputLine(sessionManager, sid, kind);
    if (options.submissionReceipt?.resolved) return alreadySubmitted();
    if (isCodeAgentKind(kind)) {
      const input = await require('./codeagent-input-guard').codeAgentInputGuard(sessionManager).check(sid, { skipMenuClose: options.codeagentModelPick === true, preserveInput: options.preserveInput === true });
      if (!input.ok) return input;
    }
    if (isCodeAgentKind(kind) && !options.codeagentModelPick) {
      // 冷启动等待期间可能才出现 /model；检查必须在所有等待之后、首个
      // payload 之前。队列内只拒绝 pending，不等它，避免 /model 自锁。
      try {
        await checkCodeAgentPromptTarget(sessionManager, sid, {
          // 当前屏幕上有没有 CodeAgent 的选择框（升级提醒、信任确认、↑↓ 选择底栏）：有就别把正文打进去、回车替人选。
          isChoiceDialog: text => (require('./group-chat-cli-ready-detector').BLOCKERS.codeagent || []).some(re => re.test(text)),
        });
      } catch (error) {
        // 被选择框挡下时留一份屏幕（取证是哪个框）。
        if (error?.code === 'cli-choice-pending') await logStartupBlock(sid, 'cli-choice-pending', sessionManager.getSessionBuffer(sid) || '');
        throw error;
      }
      // 输入框和选择框同时在屏幕上（上面按「认不出输入框」才算有框）：渲染屏上选择框底栏画在最后一个输入框之后就是还开着。
      const screenNow = {};
      if (livePtyObserver) await livePtyObserver.probe(screenNow);
      if (renderedChoiceDialog(screenNow.lastLiveScreen)) {
        await logStartupBlock(sid, 'cli-choice-pending', sessionManager.getSessionBuffer(sid) || '');
        throw Object.assign(new Error('CodeAgent 正在等你在终端里做选择，本条消息未发送；请点「打开 CLI」处理完后再发送。'), { notSent: true, code: 'cli-choice-pending' });
      }
    }
    if (commandScreen) { const lines = await commandScreen.lines(); commandBefore = outcomes.commandEcho(lines, prompt); commandBox = outcomes.boxText(lines); }
    const beforeBufferLength = String(sessionManager.getSessionBuffer(sid) || '').length;
    const beforeWrite = sessionManager.getGroupChatLastActivity(sid);
    // 分块投喂（2026-09-03）：单次 write 几十 KB 会把 node-pty 的 inSocket 队列灌满，
    //   随后那个 \r 被追加进同一条队列，很可能与 BP_END 落进 CLI 的同一个 stdin chunk
    //   被当粘贴尾巴吃掉。分片写让队列在最后一片写完时接近空，\r 才可能独立成块。
    const baselineMarker = snapshotPasteMarker(sessionManager, sid);
    // 剪贴板不碰（2026-11-29）：CodeAgent 只在收到「内容全是空白」的粘贴时才去读剪贴板图片，
    // writeBracketedPaste 已保证每段都带文字（pty-prompt-submit.js mergeBlankPieces）。原来投递前「清掉剪贴板图片、不放回」
    // 的保护（codeagent-clipboard-guard.js）认不出图、又会吞掉用户的截图，已撤。
    assertCodeAgentSubmission(options);
    // 上面几道屏幕检查都要等：等的时候被停了就不写；编辑器已经把正文载进输入框的，清掉。
    if (sendCancelled(options)) return { ...CANCELLED_BEFORE_SEND, ...(usedCodexEditorInput ? { cleared: await clearPasted() } : {}) };
    const ticket = options.codeagentSubmission;
    let pasteOpen = false, pasteTail = '';
    const pasteManager = ticket ? { writeToSession(id, data) {
      assertCodeAgentSubmission(options);
      notifySubmissionHandoff(sid, kind, options);
      sessionManager.writeToSession(id, data);
      pasteTail = (pasteTail + data).slice(-6);
      pasteOpen = !pasteTail.endsWith('\x1b[201~');
    } } : sessionManager;
    if (ticket) ticket.endPaste = () => {
      if (pasteOpen) { sessionManager.writeToSession(sid, '\x1b[201~'); pasteOpen = false; }
    };
    try {
    if (!usedCodexEditorInput) await writeBracketedPaste(pasteManager, sid, prompt, {
      inlinePieces: isClaudeFamily(kind), // 不让 Claude 把整段标成 <pasted_content>（见 pty-prompt-submit）
      chunkSize: Number(_deps && _deps.bracketedPasteChunkSize) || undefined,
      gapMs: Number(_deps && _deps.bracketedPasteChunkGapMs) || undefined,
    });
    } finally { if (ticket) delete ticket.endPaste; }
    const codexPasteFlushed = usedCodexEditorInput || require('./codex-pty-input').flushCodexPasteInput(sessionManager,sid,kind,prompt);
    noteSubmittedPrompt(sid, kind, prompt); // codex 记录原始 prompt 供 transcript 提交校验（claude no-op）
    // BP_END 紧贴 \r 时 Ink 把 \r 当 paste 尾巴忽略，所以必须隔开再发。
    //   隔多久以前写死 500ms —— 短 prompt 够用，长 prompt 必然还在消化窗口内，
    //   于是"输入越长越容易卡输入框"。改成两条：
    //     1) settle 上限随体积走（computeSettleMs）
    //     2) 屏幕上出现新的折叠标记就提前收工（正向信号，不再干等）
    //   bracketedPasteSettleMs 显式配置时仍按固定值走，保留测试与应急旁路。
    const configuredSettleMs = Number(_deps && _deps.bracketedPasteSettleMs);
    const pasteSettleMs = Number.isFinite(configuredSettleMs) && configuredSettleMs > 0
      ? configuredSettleMs
      // On Windows Codex, End flushes the native paste state before the Enter
      // queued behind it. The ordered key boundary replaces a guessed delay;
      // the task-start acknowledgement and bounded recovery below still apply.
      : codexPasteFlushed ? 0 : computeSettleMs(String(prompt || '').length, {
        minMs: Number(_deps && _deps.bracketedPasteSettleMinMs) || undefined,
        maxMs: Number(_deps && _deps.bracketedPasteSettleMaxMs) || undefined,
      });
    // The CLI drawing the end of this message is the earliest proof it consumed
    // the paste; the size-based settle stays as the ceiling when it never shows.
    await waitForPasteSettled({ sessionManager, sid, settleMs: pasteSettleMs, baselineMarker,
      echoNeedle: usedCodexEditorInput ? null : echoNeedle(prompt),
      readOutputSince: typeof sessionManager.getSessionOutputSince === 'function'
        ? () => sessionManager.getSessionOutputSince(sid, outputMarkBefore) : null });
    if (options.shouldSubmit && !options.shouldSubmit()) return {ok:false,stopped:true,notSent:true,cleared:await clearPasted(),reason:'派工已暂停或取消，本条未提交'};
    if (options.submissionReceipt?.resolved) return alreadySubmitted();
    // One Enter first.  Extra Enters are conditional on the absence of a
    // semantic work-start acknowledgement, rather than being fired blindly.
    // This mirrors the normal-session runtime truth and avoids accidental
    // empty submissions after a prompt already started.
    assertCodeAgentSubmission(options);
    // 命令要真的在输入框里才按回车；不重打、不清（字可能还在路上）。打字前就认不出输入框的旧样式照旧按一次，但下面不会报成功。
    if (commandScreen && commandBox !== null) {
      let shown = null;
      for (const end = Date.now() + (Number(_deps.interactiveTypedMs) || 5000); ;) {
        const lines = await commandScreen.lines(); shown = outcomes.boxText(lines, prompt);
        if (outcomes.typedInBox(shown, prompt) || /^\[Pasted/i.test(shown || '') || (shown?.length >= 40 && outcomes.squash(prompt).startsWith(shown.replace(/(?:…|\.\.\.)$/, '')))) { shown = true; break; }
        if (Date.now() >= end) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      assertCodeAgentSubmission(options);
      if (shown !== true) { const message = `没看到 ${String(prompt).trim().split(/\s+/)[0]} 进入终端输入框，没有按回车，命令没有执行；请到终端看一眼再发`;
        return { ok: false, notSent: true, sendStatus: 'rejected', code: 'codeagent-command-not-typed', error: 'codeagent-command-not-typed', mode: 'interactive-command', enterAttempts: 0, message, reason: message }; }
    }
    if (ticket) ticket.submitted = true;
    const typedSeq = require('./codeagent-model-picker').userInputSeq(sid);
    sessionManager.writeToSession(sid, '\r');
    let enterAttempts = 1;
    // 没有开工回报、只凭「屏幕在跑且输入框空」就算送达的次数：先记着，看真实发生多少再决定要不要改。只记类型和用时，不记原文。
    const enteredAt = Date.now(), noteIndirectAck = source => { if (!isCodeAgentKind(kind)) return;
      try { require('./codeagent-input-guard').codeAgentInputGuard(sessionManager).diagnose('sent-without-ack', { reason: source, stage: 'after-enter', kind, first: freshlySpawned, waitedMs: Date.now() - enteredAt, enters: enterAttempts }); } catch { /* 只是计数 */ } };
    if (interactiveCommand) {
      // This interactive command has no agent-turn acknowledgement. The user
      // operates the visible terminal; never retry Enter into an unknown menu.
      // /welink 打开的是菜单，从哪个入口发都不等开工、不补回车：补的那一下会替用户选中「扫码新建」。
      const outcome = !commandScreen || commandBox === null ? 'unknown' : await outcomes.waitOutcome(() => commandScreen.lines(), prompt, commandBefore, { maxMs: Number(_deps.interactiveOutcomeMs) || 8000, alive: () => !ticket?.cancelled });
      if (outcome === 'executed') return { ok: true, sendStatus: 'ok', mode: 'interactive-command', enterAttempts, acknowledgementSource: 'screen' };
      const name = String(prompt).trim().split(/\s+/)[0];
      return { ok: true, unconfirmed: true, sendStatus: 'unconfirmed', mode: 'interactive-command', enterAttempts, acknowledgementSource: null,
        message: outcome === 'pending' ? `${name} 还在终端输入框里，没确认执行，请到终端看一眼` : `没确认 ${name} 是否执行，请到终端看一眼` };
    }
    if (modelCommand) {
      const deadline = Date.now() + 12000;
      const probe = {};
      const picker = modelCommand === 'codeagent-picker' ? require('./codeagent-model-picker') : null;
      let inputPendingSince = 0;
      while (Date.now() < deadline) {
        // CodeAgent 的菜单回执必须与 picker 使用相同的实际尺寸和有序 resize。
        // 固定 120×30 的普通运行探针会把 36 行重绘的菜单顶部滚走，误报未打开。
        if (modelPickerScreen) probe.lastLiveScreen = await modelPickerScreen.lines();
        else await livePtyObserver?.probe(probe);
        const fresh = stripAnsi(sessionManager.getSessionOutputSince?.(sid, outputMarkBefore) || '');
        if (require('./cli-model-command').modelCommandAcknowledged(modelCommand, (probe.lastLiveScreen || []).join('\n'), fresh)) {
          return { ok: true, sendStatus: 'ok', enterAttempts, acknowledgementSource: 'cli-model-command' };
        }
        // CodeAgent 的斜杠补全浮层可能吸收首下回车、把 /model 原样留在输入框里；
        // 仅在实时屏连续 800ms 正向确认「菜单未打开且 /model 仍在输入框」时补发唯一一次回车，画面不明时绝不盲补。
        if (picker && enterAttempts === 1 && Array.isArray(probe.lastLiveScreen) && probe.lastLiveScreen.length
          && !picker.modelDialogVisible(probe.lastLiveScreen) && picker.modelCommandLeftInInput(probe.lastLiveScreen)) {
          if (!inputPendingSince) inputPendingSince = Date.now();
          else if (Date.now() - inputPendingSince >= 800 && !options.stopWaiting?.() && picker.userInputSeq(sid) === typedSeq) {
            sessionManager.writeToSession(sid, '\r');
            enterAttempts = 2;
            inputPendingSince = 0;
          }
        } else {
          inputPendingSince = 0;
        }
        if (require('./host-shell-detector').detectHostShellTakeover(sessionManager.getSessionBuffer(sid))) {
          return { ok: false, notSent: true, sendStatus: 'rejected', enterAttempts, message: 'CLI 已退出，请重启会话后再切换模型' };
        }
        if (options.stopWaiting?.()) break; // 用户点了「现在就发」：不再等菜单回执
        if (modelCommand === 'codex-picker' && await codexRejectedBusyCommand(livePtyObserver, codexBusyBaseline)) {
          return { ok: false, notSent: true, sendStatus: 'rejected', enterAttempts, message: 'Codex 仍在处理上一轮，模型命令未执行' };
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      // A local menu never starts a model turn. An extra Enter could select
      // its highlighted model, so uncertainty cannot trigger Enter recovery.
      return { ok: true, sendStatus: 'stuck', enterAttempts, acknowledgementSource: null,
        message: '模型命令尚未确认，请查看终端；未自动补发回车' };
    }
    // Local settings commands do not start an agent turn. Their own explicit
    // acknowledgement must decide success; a TUI repaint is not confirmation.
    if (options.localCommandObserver) {
      const confirmation = await options.localCommandObserver.wait();
      return {ok:confirmation.ok,sendStatus:confirmation.ok ? 'ok' : 'stuck',
        message:confirmation.message,enterAttempts,acknowledgementSource:'local-command'};
    }
    // Codex 的 /new、/clear 不触发提交 hook，也不开工；它的确认就是「Hub 跟上了新线程」
    // （新线程的 SessionStart 改绑了 codexSid）。不等开工信号、不补回车，否则既白等十几秒，
    // 又会亮出「补发」——一点就再开一条线程。明确被拒则等空闲后只再提交一次。
    if (codexThreadSwitch) {
      const outcome = await waitCodexThreadSwitch(sessionManager, sid, codexSidBefore, livePtyObserver, codexBusyBaseline, outputMarkBefore);
      if (outcome === 'switched') {
        return { ok: true, sendStatus: 'ok', enterAttempts, acknowledgementSource: 'codex-thread-switch',
          acknowledgementObservedAt: Date.now(), acknowledgementTurnId: null };
      }
      if (outcome === 'rejected') {
        if (!options.retriedAfterBusyReject) {
          console.warn(`[group-chat] codex(${sid.slice(0, 8)}) rejected ${String(prompt).trim()} while its previous task was still finishing; submitting once more after it settles`);
          await waitCodexSettled(livePtyObserver);
          return await sendToPtyImpl(sid, prompt, kind, { ...options, retriedAfterBusyReject: true, workspaceRulesPrepared: true });
        }
        return { ok: false, notSent: true, sendStatus: 'rejected', error: 'cli-busy-rejected', enterAttempts, acknowledgementSource: null,
          message: 'Codex 仍在处理上一轮，命令被拒绝、没有执行；请稍后再发' };
      }
      console.warn(`[group-chat] codex(${sid.slice(0, 8)}) ${String(prompt).trim()} not confirmed by a thread switch`);
      return { ok: true, sendStatus: 'stuck', enterAttempts, acknowledgementSource: null };
    }

    // 2026-05-05 fix（虚警 bug）：单点 500ms 后查一次 lastActivity 变化，对 claude
    //   慢启动场景误判 stuck（实测：\r 后 claude TUI 渲染 user message + 启 streaming
    //   延迟在 200-1500ms 间，500ms 单点窗口边缘 case 失败率高 → 卡片显示"输入卡顿"
    //   但实际 25s 内已输出 750 字）。改成轮询窗口：activity 一变就早 break，
    //   仅真 stuck 时跑满 1500ms 才标。正常情况 dispatch 净延迟仍 < 1s。
    let sendStatus = 'ok';
    // 确实补过回车、补后屏幕也没有任何运行迹象，仍没回报开工：dispatcher 据此提早查「没收到」（#1614 P0-2）。
    let enterRecoveryUnconfirmed = false;
    let acknowledgement = null;
    let probeState = null;
    if (turnStart) {
      // Large bracketed pastes need time to leave the TUI input state.
      // 实测（20260831，Codex CLI 0.151.0，222 行 / 14,061 字）：从提交到 task_started
      //   稳定落在 4708-4847ms。窗口若取 4000ms，这条"有条件"的补 Enter 就变成每次必发，
      //   3 次试验里还多打出过一个 Codex turn。取 9s 留约 2 倍余量：宁可晚 5 秒报 stuck，
      //   也不要在 agent 已经开工后再补一次回车。
      // 照发的首句（CLI 可能还在启动）多等一会儿开工回报，免得 CLI 只是慢、却被判成没发出、用户再发一遍。
      const firstAckMs = Math.max(20, Number(_deps && (_deps.agentTurnStartAckMs || _deps.codexTurnStartAckMs) || 9000))
        * (firstPromptUnready ? 2 : 1);
      const recoveryAckMs = Math.max(20, Number(_deps && (_deps.agentTurnStartRecoveryMs || _deps.codexTurnStartRecoveryMs) || 6000));
      const configuredRetryMax = Number(_deps && _deps.agentTurnStartRetryMax);
      const retryMax = Number.isFinite(configuredRetryMax)
        ? Math.max(0, Math.min(2, configuredRetryMax))
        : 1;
      probeState = { baselineLength: beforeBufferLength, liveCandidate: null, ringCandidate: null };
      acknowledgement = await awaitCodeAgentSubmission(waitForAgentWorkStart(turnStart, sessionManager, sid, kind, firstAckMs, probeState, livePtyObserver, { observerOnly: firstPromptUnready }), options);
      const choicePending = async () => {
        if (acknowledgement || !probeState.choiceDialog) return;
        console.warn(`[group-chat] ${kind}(${sid.slice(0, 8)}) a choice dialog is waiting in the terminal and the prompt did not start; reporting not sent, no recovery Enter`);
        await logStartupBlock(sid, 'cli-choice-after-write', sessionManager.getSessionBuffer(sid) || '');
        throw Object.assign(new Error(CHOICE_PENDING_AFTER_WRITE), { notSent: true, code: 'cli-choice-pending', afterWrite: true });
      };
      await choicePending();
      let recoveryAttempts = 0;
      // PTY activity alone is not proof of submission: Codex redraws the input
      // box while a `[Pasted Content …]` block is still waiting for Enter. A
      // provider lifecycle event is the semantic acknowledgement. If absent,
      // send a late isolated Enter only then, exactly as the user would.
      // 「屏幕在跑」到底该不该补回车，取决于**输入框里还有没有没提交的粘贴内容**
      //   （2026-09-03，实测逼出来的）。
      //   旧写法只看 looksAlreadyRunning：命中就 continue，而 retryMax=1 时那个 continue
      //   直接把 attempt 推到上限、循环结束 —— **补发回车一次都没发**却报了 stuck。
      //   实测现场（Codex 普通会话 220 行）正是如此：上一轮答案还在收尾，屏幕被读成"在跑"，
      //   于是 220 行 prompt 以 `› [Pasted Content 10377 chars]` 永远留在输入框里，
      //   enterAttempts 停在 1，用户干等。
      //
      //   两种情形都真实存在，区分它们的不是预算而是正向证据：
      //     - 屏幕末尾还挂着折叠标记 → 这次粘贴**没提交**，补回车是唯一救援，必须发；
      //     - 屏幕在跑且输入框是空的 → prompt 已经进去了，确认只是慢，补回车才会多起一轮
      //       （那正是 unit-groupchat-redundant-enter-guard 锁住的实测教训）。
      //   注意只看可见屏幕末尾行：ring buffer 是只增历史，提交成功后标记依然留在里面。
      const maxRunningExtends = Math.max(0, Number(_deps && _deps.agentTurnStartRunningExtends) || 2);
      let runningExtends = 0;
      // 记下「看到屏幕在跑、且输入框里没有未提交的折叠粘贴」这个观察，
      //   循环结束后用它把"确认迟到"和"真的卡住"分开。
      let observedRunningWithClearInput = false;
      let cliExitedDuringAck = false;
      for (let attempt = 0; !acknowledgement && attempt < retryMax;) {
        assertCodeAgentSubmission(options);
        // A slash command or CLI crash can return to PowerShell during the
        // acknowledgement wait. Recovery Enter must never reach that shell.
        if (require('./host-shell-detector').detectHostShellTakeover(sessionManager.getSessionBuffer(sid))) { cliExitedDuringAck = true; break; }
        if (turnStart.started || turnStart.resolved) {
          acknowledgement = turnStart.acknowledgement;
          break;
        }
        await choicePending();
        const pasteStillPending = pasteStillInInputBox(probeState, prompt);
        if (!pasteStillPending && looksAlreadyRunning(probeState)) {
          // CodeAgent 只有认出空输入框才算「输入框是空的」；认不出时照样延长等待、不补回车，但不据此记成已提交。
          if (!isCodeAgentKind(kind) || codeAgentInputState(probeState.lastLiveScreen || probeState.lastLiveLines, prompt) === 'empty') observedRunningWithClearInput = true;
          if (runningExtends >= maxRunningExtends) {
            console.warn(`[group-chat] ${kind} work-start still unconfirmed for ${sid.slice(0, 8)}, but the input box is clear and the screen reads running; not pressing Enter`);
            break;
          }
          runningExtends += 1;
          console.warn(`[group-chat] ${kind} work-start unconfirmed for ${sid.slice(0, 8)} but the screen already reads running; extending the wait ${runningExtends}/${maxRunningExtends} instead of pressing Enter`);
          acknowledgement = await awaitCodeAgentSubmission(waitForAgentWorkStart(turnStart, sessionManager, sid, kind, recoveryAckMs, probeState, livePtyObserver, { observerOnly: firstPromptUnready }), options);
          continue;
        }
        // 等开工期间终端进了 WeLink 连接页：不补回车，按「可能没提交」如实报。
        if (isCodeAgentKind(kind) && await sessionManager.welinkAtPage?.(sid)) break;
        // 发出之后用户在终端里按过键：框里可能是他还没想发的字，补回车会替他发出去（2026-12-25，各家 CLI 都一样）。
        if (require('./codeagent-model-picker').userInputSeq(sid) !== typedSeq) break;
        attempt += 1;
        recoveryAttempts += 1;
        enterAttempts += 1;
        assertCodeAgentSubmission(options);
        // 补回车也过闸（队友来访：分身配置已改、旧会话已撤销）：不补，并清掉输入框里残留的原文。
        if (options.shouldSubmit && !options.shouldSubmit()) {
          // Codex 的清行不认内容：原文已经不在输入框里时不清，框里可能是用户自己刚打的字。
          const cleared = isCodexCliKind(kind) && !pasteStillPending ? true : await clearPasted();
          return { ok: false, stopped: true, notSent: pasteStillPending, cleared, enterAttempts: enterAttempts - 1, sendStatus: 'stopped', reason: '提交条件已不满足，未补回车' };
        }
        console.warn(`[group-chat] ${kind} prompt has no agent work-start acknowledgement for ${sid.slice(0, 8)}${pasteStillPending ? ' and pending text is still sitting in the input box' : ''}; sending late Enter recovery ${attempt}/${retryMax}`);
        sessionManager.writeToSession(sid, '\r');
        acknowledgement = await awaitCodeAgentSubmission(waitForAgentWorkStart(turnStart, sessionManager, sid, kind, recoveryAckMs, probeState, livePtyObserver, { observerOnly: firstPromptUnready }), options);
      }
      await choicePending();
      // 「屏幕跑过 + 输入框是空的」本身就是提交成功的证据（2026-09-03）。
      //   实测现场：新建 Codex 会话的**第一轮**，rollout 还没绑定所以 task_started 迟到，
      //   而答案又短到 running footer 没撑够确认帧 —— 于是没有任何 lifecycle 确认。
      //   但屏幕上答案已经打出来了、输入框空着。此时报 stuck 是自相矛盾的：
      //   stuck 的含义是「prompt 还躺在输入框里没提交」，而我们明明观察到它离开了输入框。
      //   照报不误的话，用户会在一次完全正常的发送上看到「⚠ 消息可能没提交」。
      //   注意这只在**从未按过补发回车**的路径上成立；真正卡住的那条路输入框里有折叠标记，
      //   走的是上面补回车的分支，拿不到确认仍然如实报 stuck。
      if (!acknowledgement && observedRunningWithClearInput && !options.submissionReceipt && !firstPromptUnready) {
        noteIndirectAck('pty-running-input-clear');
        console.warn(`[group-chat] ${kind} prompt has no lifecycle acknowledgement for ${sid.slice(0, 8)}, but the screen ran with a clear input box; treating it as submitted`);
        acknowledgement = { source: 'pty-running-input-clear', observedAt: Date.now(), turnId: null };
      }
      // 带回执的发送（下方输入框）同理（2026-10-10 用户：「可能没收到，要不要补发」经常误报）。
      //   回执要求 CLI 回报的原文逐字相同，回报迟到或改写过（AI 还在答、新消息排队，长粘贴包装）
      //   就一直拿不到。只要原文已离开输入框、屏幕在跑，就记作「已送达、未逐字确认」：不报卡住、
      //   不补回车；之后逐字回报到达仍会把回执升级为已确认。原文还在输入框才是没提交的正向证据。
      if (!acknowledgement && !cliExitedDuringAck && options.submissionReceipt && !firstPromptUnready) {
        if (livePtyObserver) await livePtyObserver.probe(probeState);
        // CodeAgent 的输入框能认出来（见 pty-prompt-submit 的 codeAgentInputState）：要看到框里确实空了才算送达，
        //   认不出框时宁可报「可能没提交」让用户补发，也不悄悄记成已送达（2026-10-28 同事反馈卡在输入框里）。
        const inputCleared = !pasteStillInInputBox(probeState, prompt)
          && (!isCodeAgentKind(kind) || codeAgentInputState(probeState.lastLiveScreen || probeState.lastLiveLines, prompt) === 'empty');
        if (inputCleared && (observedRunningWithClearInput || looksAlreadyRunning(probeState))) {
          noteIndirectAck('pty-input-cleared');
          console.warn(`[group-chat] ${kind} prompt for ${sid.slice(0, 8)} left the input box and the screen is running, but no exact receipt yet; treating it as delivered`);
          acknowledgement = { source: 'pty-input-cleared', observedAt: Date.now(), turnId: null };
        }
      }
      // 等确认期间 CLI 退回了命令行：明确报失败（不是 notSent，退出前正文可能已写进 CLI）。
      if (!acknowledgement && cliExitedDuringAck) {
        const exitBuffer = sessionManager.getSessionBuffer(sid) || '';
        const terminalTail = terminalTailLines(exitBuffer);
        await logStartupBlock(sid, 'cli-exited-during-ack', exitBuffer);
        return { ok: false, sendStatus: 'cli-exited', error: 'cli-exited', enterAttempts, acknowledgementSource: null,
          message: 'CLI 已退出到命令行，消息可能没有被接收，未补回车', ...(terminalTail.length ? { terminalTail } : {}) };
      }
      // 没就绪照发、CLI 也没回报开工：正文已经写进终端、回车也按过了，不能断言「没发出」（hook 可能只是迟到，
      // 断言没发出会摘掉回执，用户照提示再发，CLI 就收到两条——复核 P1）。按「结果待确认」报：保留回执等迟到的确认，
      // 由已有的「可能没提交」提示让用户先核对终端再决定是否补发。
      if (!acknowledgement && firstPromptUnready) {
        console.warn(`[group-chat] ${kind}(${sid.slice(0, 8)}) first prompt sent before the CLI was ready and not acknowledged yet; reporting unconfirmed`);
        await logStartupBlock(sid, 'first-prompt-unconfirmed', sessionManager.getSessionBuffer(sid) || '');
      }
      if (!acknowledgement) {
        console.warn(`[group-chat] ${kind} prompt submission not acknowledged for ${sid.slice(0, 8)} after late Enter recovery`);
        sendStatus = 'stuck';
        enterRecoveryUnconfirmed = recoveryAttempts > 0 && !observedRunningWithClearInput && !looksAlreadyRunning(probeState)
          && !cliExitedDuringAck && !firstPromptUnready;
      } else if (recoveryAttempts > 0) {
        sendStatus = 'auto_recovered';
      }
    } else {
      // Compatibility fallback for lightweight test/mocked managers without a
      // lifecycle event bus.  A repaint is weaker evidence, but still better
      // than reporting success after total silence.
      await new Promise(r => setTimeout(r, 1500));
      if (sessionManager.getGroupChatLastActivity(sid) === beforeWrite) sendStatus = 'stuck';
    }
    if (options.submissionReceipt?.status === 'content-mismatch') sendStatus = 'content-mismatch';
    // Codex 写完 task_complete 后还要收尾（Stop hook 等），这段时间 TUI 仍算「任务进行中」：
    // 普通提问会被排队，斜杠命令却被直接拒绝（'/new' is disabled while a task is in progress），
    // 而收尾中的工作行又会被上面当成「已开工」。明确被拒 = 没有执行，等空闲后只再提交一次。
    if (isCodexCliKind(kind) && /^\s*\//.test(String(prompt || ''))
        && await codexRejectedBusyCommand(livePtyObserver, codexBusyBaseline)) {
      if (!options.retriedAfterBusyReject) {
        console.warn(`[group-chat] codex(${sid.slice(0, 8)}) rejected a slash command while its previous task was still finishing; submitting once more after it settles`);
        await waitCodexSettled(livePtyObserver);
        return await sendToPtyImpl(sid, prompt, kind, { ...options, retriedAfterBusyReject: true, workspaceRulesPrepared: true });
      }
      return { ok: false, notSent: true, sendStatus: 'rejected', error: 'cli-busy-rejected', enterAttempts, acknowledgementSource: null,
        message: 'Codex 仍在处理上一轮，命令被拒绝、没有执行；请稍后再发' };
    }
    // Antigravity left the legacy restart branch for this fast path; keep writing
    // the restart receipt that hub-restart's resumeGroup waits on.
    if (isAntigravityKind(kind) && acknowledgement
        && (options.restartContinuation || sessionManager.restartContinuationSessions?.has(sid))) {
      sessionManager.restartContinuationReceipts ||= new Map();
      sessionManager.restartContinuationReceipts.set(sid, { id: options.clientSubmissionId || require('crypto').randomUUID(), status: 'accepted' });
      sessionManager.restartContinuationSessions?.delete(sid);
    }
    return {
      ok: sendStatus !== 'content-mismatch',
      sendStatus,
      ...(usedCodexEditorInput ? { mode: 'codex-editor' } : {}),
      acknowledgementSource: acknowledgement && acknowledgement.source || null,
      acknowledgementObservedAt: acknowledgement && acknowledgement.observedAt || null,
      acknowledgementTurnId: acknowledgement && acknowledgement.turnId || null,
      enterAttempts,
      ...(enterRecoveryUnconfirmed ? { enterRecoveryUnconfirmed: true } : {}),
      ...(_deps && _deps.enableSendDiagnostics ? {
        probeDiagnostics: {
          lastLiveRuntime: probeState && probeState.lastLiveRuntime || null,
          lastLiveLines: probeState && probeState.lastLiveLines || null,
          lastRingRuntime: probeState && probeState.lastRingRuntime || null,
          lastRingTail: probeState && probeState.lastRingTail || null,
        },
      } : {}),
    };
    } finally {
      // PTY writes and transcript readers are external boundaries. Any throw
      // along the path must still release the semantic acknowledgement hook.
      if (turnStart) turnStart.dispose();
      if (livePtyObserver) livePtyObserver.dispose();
      if (modelPickerScreen) modelPickerScreen.dispose();
      if (commandScreen) commandScreen.dispose();
    }
  }
  // ===========================================================================

  // 千问终端停在自己的目录信任 / 登录方式框上（#3085 第 2 轮审查）：不论会话开了多久、就绪缓存怎样，都不往里贴正文按回车，
  // 免得回车替用户选了默认项；草稿退回输入框，提示先到终端里处理。
  if (isQwenKind(kind) && _deps.cliReadyDetector?.isChoiceDialogVisible?.('qwen', sessionManager.getSessionBuffer(sid) || '')) {
    await logStartupBlock(sid, 'cli-choice-pending', sessionManager.getSessionBuffer(sid) || '');
    throw Object.assign(new Error('千问正在等你在终端里做选择（目录信任或登录方式），这条消息未发送；处理完后再发送'),
      { notSent: true, code: 'cli-choice-pending' });
  }

  // bug A 修复：发 prompt 前等 PTY 静默（不依赖 cold-start 路径）。
  //   语义层信号（stop_hook/stop_reason）触发 ≠ 设备层 PTY 静止；前者是
  //   "Claude 答完最后一个字"，后者是"终端扩音器关掉"。
  {
    const startQuiet = Date.now();
    let lastSeenPre = sessionManager.getGroupChatLastActivity(sid);
    let lastChangePre = Date.now();
    while (Date.now() - startQuiet < PRE_PROMPT_MAX_WAIT_MS) {
      await new Promise(r => setTimeout(r, FAST_PATH_POLL_MS));
      const cur = sessionManager.getGroupChatLastActivity(sid);
      if (cur !== lastSeenPre) {
        lastSeenPre = cur;
        lastChangePre = Date.now();
      }
      if (Date.now() - lastChangePre >= PRE_PROMPT_QUIET_MS) break;
    }
    const totalWait = Date.now() - startQuiet;
    if (totalWait >= PRE_PROMPT_MAX_WAIT_MS) {
      console.warn(`[group-chat] pre-prompt PTY never quiet for ${kind}(${sid.slice(0,8)}); proceeded after ${totalWait}ms ceiling`);
    }
  }

  // 第 1 次 write：仅 prompt（不带 '\r'）
  const beforeWrite = sessionManager.getGroupChatLastActivity(sid);
  await clearCodexInputLine(sessionManager, sid, kind);
  const actualPrompt = await writePromptToSession(sessionManager, sid, prompt, kind);
  noteSubmittedPrompt(sid, kind, actualPrompt);

  // 自适应安静期等待：每 50ms 检查 lastActivity，
  //   连续 250ms 无变化 → CLI paste-detect timer 已 fire，安全发 Enter
  //   一直在抖动 → 等到 MAX，仍发 \r（best effort，与老 300ms 行为同等保守）
  const startWait = Date.now();
  let lastSeen = beforeWrite;
  let lastChange = Date.now();
  while (Date.now() - startWait < FAST_PATH_MAX_WAIT_MS) {
    await new Promise(r => setTimeout(r, FAST_PATH_POLL_MS));
    const cur = sessionManager.getGroupChatLastActivity(sid);
    if (cur !== lastSeen) {
      lastSeen = cur;
      lastChange = Date.now();
    }
    if (Date.now() - lastChange >= FAST_PATH_QUIET_MS) break;
  }

  // 关键修复（2026-05-02 血泪教训第 N 次）：prompt 字符已经在 PTY stdin 里，
  //   **`\r` 必须发出去**。旧逻辑在零 echo 时直接 return false 不发 \r，导致用户的
  //   prompt 卡在 CLI 输入框需要手按 Enter — 这是用户反复反馈的核心 bug。
  //
  // 为什么 \r 多发是安全的（与"prompt 不能重发"对比）：
  //   - prompt 重发 → 输入框出现 prompt+prompt → 提交后内容污染（旧注释正确警告了这点）
  //   - \r 多发    → 输入框有 prompt 时首个 \r 触发提交，后续 \r 落入空输入框被
  //                  CLI 忽略（PowerShell 也只是显示空提示符）；不污染 prompt 内容
  //
  // 决策：echo 正常 → 发 1 次 \r；零 echo → 发 3 次 \r（间隔 150ms），让 paste-end
  //   状态机被卡在 throbbing/工具调用中的 CLI 也能"看见" Enter。
  const echoSeen = lastSeen !== beforeWrite;
  if (isCodexCliKind(kind)) {
    await writeSubmitFallbackSignals(sessionManager, sid, kind, ENTER_RETRY_TRIES, ENTER_RETRY_GAP_MS);
  } else if (echoSeen) {
    writeSubmitSignal(sessionManager, sid, kind, 0);
  } else {
    console.warn(`[group-chat] zero-echo for ${kind}(${sid.slice(0, 8)}) — sending ${ENTER_RETRY_TRIES} submit fallback signals (prompt already in PTY stdin, MUST commit)`);
    for (let i = 0; i < ENTER_RETRY_TRIES; i++) {
      writeSubmitSignal(sessionManager, sid, kind, i);
      if (i < ENTER_RETRY_TRIES - 1) {
        await new Promise(r => setTimeout(r, ENTER_RETRY_GAP_MS));
      }
    }
    // ready 重置：下轮走冷启动重新 align（本轮 prompt 已经尽力提交了）
    sessionManager.setGroupChatReady(sid, false);
  }

  // 提交后活性二次确认：再等 500ms 看 PTY 有无新输出。
  //   有 → 正常被 CLI 接住；无 → 标记 suspect（仅日志，不阻塞 turn-completion-watcher）。
  //   不在这里 return false：prompt 已发，应让 watcher 走完整流程（含 host-shell 心跳兜底）。
  await new Promise(r => setTimeout(r, POST_ENTER_VERIFY_MS));
  const afterEnter = sessionManager.getGroupChatLastActivity(sid);
  let sendStatus = 'ok';
  if (afterEnter === lastSeen) {
    console.warn(`[group-chat] post-Enter still zero-echo for ${kind}(${sid.slice(0, 8)}) — trying _autoRecoverSend`);
    const recovered = await _autoRecoverSend({
      sid, kind, prompt, echoSeen,
      timing: { ENTER_RETRY_GAP_MS, POST_ENTER_VERIFY_MS },
    });
    if (recovered) {
      console.log(`[group-chat] _autoRecoverSend recovered ${kind}(${sid.slice(0, 8)}) mode=${echoSeen ? 'enter_only' : 'rewrite_full'}`);
      sendStatus = 'auto_recovered';
    } else {
      console.warn(`[group-chat] _autoRecoverSend failed for ${kind}(${sid.slice(0, 8)}); upgrading to send_stuck`);
      sendStatus = 'stuck';
    }
  }
  return { ok: true, sendStatus };  // 兼容老调用方（boolean truthy）
}

// ---------------------------------------------------------------------------
// extractStreamingText — Card optimization Task 5+6+12（2026-05-01）
//   流式预览净化（方案 C：tap 优先 + placeholder 兜底）。
//   v1（T5/T6）：tap 没数据时退到 PTY ringBuffer + ANSI 剥离 + 行级黑名单。
//   v2（fix）：用户多方审查反馈——PTY 流式期本质不可信（Claude TUI throbbing
//             "thinking with xhigh effort"/"Waddling..." 装饰行 + Codex prompt echo
//             残片 "W/Wo/or" 都进过 preview）。三家审查（Gemini/Codex/DeepSeek V4-pro）
//             一致推荐方案 C：放弃 PTY 兜底，没 tap 数据就显示空 + renderer 端"💭 思考中…"
//             占位，承认 streaming 阶段 PTY 内容不可信。
//   返回 { source: 'tap'|'placeholder', blocks: Array<Block>, text: string }
//   kind 参数保留为 API 稳定性（未使用）。
function extractStreamingText(sid, _kind, { lastSegment = false } = {}) {
  const native = (_deps.sessionManager.getNativeSession?.(sid) || _deps.sessionManager.getNativeCodex?.(sid));
  if (native) {
    const blocks = native.blocks();
    const latest = lastSegment ? blocks.findLast(block => block.text?.trim()) : null;
    return { source: native.isCliProvider ? 'provider-cli' : _deps.sessionManager.getSession?.(sid)?.runtimeBackend === 'acp' ? 'acp' : 'codex-app-server',
      blocks: lastSegment ? (latest ? [latest] : []) : blocks,
      text: lastSegment ? latest?.text || '' : blocks.map(b => b.text).join('').slice(-500) };
  }
  const { transcriptTap } = _deps;
  const nativeClaude = _deps.sessionManager?.getNativeClaude?.(sid);
  if (nativeClaude) {
    const record = nativeClaude.active;
    const answer = record && nativeClaude.transcript().find(item => item.id === record.userMessageId + ':assistant');
    const text = answer?.text || '';
    return { source: 'claude-stream-json', text, blocks: text ? [{ type: 'text', text }] : [] };
  }
  const tapBlocks = transcriptTap.getStreamingText(sid);
  if (Array.isArray(tapBlocks) && tapBlocks.length > 0) {
    const text = tapBlocks
      .filter(b => b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('')
      .slice(-500);
    return { source: 'tap', blocks: tapBlocks, text };
  }

  // 没有结构化 tap 数据（Claude streaming 期 Stop hook 未触发 / Codex spike FAIL 永远走兜底）
  //   → 返回空，renderer 显示"💭 思考中…"占位。**不再回退 PTY ringBuffer。**
  return { source: 'placeholder', blocks: [], text: '' };
}

// ---------------------------------------------------------------------------
// cleanBufLen — 心跳指示器 - PTY buffer 剥 ANSI/spinner 后的"可读字符数"
//   用途：streaming 期间推 partial.cleanBufLen，卡片显示"已输出约 N 字"心跳
//   精度：含 CLI 自身状态条文案（"Computing..." "Brewed for 1m"），是活跃度近似值
function cleanBufLen(buf) {
  if (!buf) return 0;
  const cleaned = String(buf)
    .replace(/\[[0-9;?]*[A-Za-z]/g, '')   // ANSI CSI
    .replace(/\][^]*/g, '')   // OSC
    .replace(/[()][\w]/g, '')              // charset
    .replace(/[\b\r]/g, '')                       // backspace + CR
    .replace(/[✻✶✽✢●·*⏺⠁⠂⠄⠈⠐⠠⡀⢀]/g, '');     // spinner symbols
  return cleaned.length;
}

// ---------------------------------------------------------------------------
// _autoRecoverSend — sendToPty verify 失败时的单次自动恢复（2026-05-03）
// 决策依据：echoSeen 物理标志位（不依赖任何字符串匹配/魔数）
//   echoSeen=true  → prompt 已在输入框，仅 \r 没生效 → 补 1x \r
//   echoSeen=false → prompt 完全未进 PTY        → 重写 prompt + 1x \r
// 返回 true=verify 通过；false=仍未恢复，调用方应升级 send_stuck。
async function _autoRecoverSend({ sid, kind, prompt, echoSeen, timing }) {
  const { sessionManager } = _deps;
  const before = sessionManager.getGroupChatLastActivity(sid);
  if (echoSeen) {
    writeSubmitSignal(sessionManager, sid, kind, 1);
  } else {
    await clearCodexInputLine(sessionManager, sid, kind);
    const actualPrompt = await writePromptToSession(sessionManager, sid, prompt, kind);
    noteSubmittedPrompt(sid, kind, actualPrompt);
    await new Promise(r => setTimeout(r, (timing && timing.ENTER_RETRY_GAP_MS) || 150));
    writeSubmitSignal(sessionManager, sid, kind, 1);
  }
  await new Promise(r => setTimeout(r, (timing && timing.POST_ENTER_VERIFY_MS) || 500));
  const after = sessionManager.getGroupChatLastActivity(sid);
  // void kind: 保留参数名以便日志使用
  void kind;
  return after !== before;
}

// ---------------------------------------------------------------------------
// resendCurrentPrompt — 手动 [📤 发送] 按钮的后端入口（2026-05-03）
// 与 _autoRecoverSend 不同的是：手动按钮 caller 没有 dispatchPromptToSub 当时的
// echoSeen 上下文（dispatch 已经结束很久了），所以用 ring-buffer 末尾 grep prompt
// 第一行（promptHeader 指纹）来判定输入框是否还含 prompt。
// 返回 { ok, mode, reason? }，mode ∈ 'enter_only' | 'rewrite_full'。
function inspectPromptSubmissionState({ sid, kind, promptHeader }) {
  const { sessionManager } = _deps;
  kind = resolveRuntimeKind(sessionManager, sid, kind);
  const buf = String(sessionManager.getSessionBuffer(sid) || '');
  const tail = buf.slice(-2048);
  const visible = stripAnsi(tail).replace(/\r/g, '\n');
  const lines = visible.split('\n').slice(-80);
  const collapsedPaste = /\[(?:Pasted (?:Content|text)[^\]]*)\]/i.test(lines.slice(-12).join('\n'));
  const headerVisible = !!(promptHeader && lines.slice(-12).join('\n').includes(promptHeader));
  if (headerVisible) return { state: 'input_pending', evidence: 'prompt_header_visible' };
  // Ring history is append-only: a collapsed marker can remain after a prompt
  // was successfully submitted. Treat it as diagnostic evidence only; the
  // live paste-trapped monitor owns bounded Enter recovery for that marker.
  if (collapsedPaste) return { state: 'possible_input_pending', evidence: 'collapsed_paste_marker' };
  const runtime = classifyTerminalRuntime(kind, lines);
  if (runtime.state === RUNTIME_RUNNING) {
    return { state: 'running_clear', evidence: runtime.reason || 'provider_running' };
  }
  if (runtime.state === 'idle') return { state: 'input_clear_idle', evidence: runtime.reason || 'provider_idle' };
  return { state: 'unknown', evidence: runtime.reason || 'ambiguous_screen' };
}

// 「没收到」判据专用的屏幕检查（#1614）：宁可漏判，不误杀正在跑的成员。
//   - 只看发送前记下的锚点之后新增的输出（锚点找不到时缓冲已整体滚过，全部算新输出）；
//   - 先认运行迹象：看到就返回 running，调用方不再判「没收到」；
//   - 正文指纹只认调用方提供的本轮唯一回答路径或交答标识，去空白比对、至少 24 字；没有指纹不做文字比对；
//   - Claude Code 用光标右移代替空格、用光标定位代替换行，先还原再剥控制码。
function normalizeTerminalText(raw) {
  return stripAnsi(String(raw || '')
    .replace(/\x1b\[(\d*)C/g, (_m, n) => ' '.repeat(Math.min(200, Math.max(1, Number(n) || 1))))
    .replace(/\x1b\[(\d*)G/g, ' ')
    .replace(/\x1b\[\d*(?:;\d*)?[Hf]/g, '\n'))
    .replace(/\r/g, '\n');
}

function inspectNotReceivedScreen({ sid, kind, anchor, fingerprint }) {
  const { sessionManager } = _deps;
  kind = resolveRuntimeKind(sessionManager, sid, kind);
  const buf = String(sessionManager.getSessionBuffer(sid) || '');
  const at = anchor ? buf.lastIndexOf(anchor) : -1;
  const fresh = (at >= 0 ? buf.slice(at + anchor.length) : buf).slice(-8192);
  if (!fresh.trim()) return { state: 'unknown', evidence: 'no_output_since_send' };
  const text = normalizeTerminalText(fresh);
  const lines = text.split('\n').filter(line => line.trim()).slice(-80);
  const compact = text.replace(/\s+/g, '');
  const runtime = classifyTerminalRuntime(kind, lines);
  if (runtime.state === RUNTIME_RUNNING || /esctointerrupt/i.test(compact)) {
    return { state: 'running', evidence: runtime.state === RUNTIME_RUNNING ? (runtime.reason || 'provider_running') : 'esc_to_interrupt' };
  }
  const mark = String(fingerprint || '').replace(/\s+/g, '');
  if (mark.length >= 24 && compact.includes(mark)) return { state: 'input_pending', evidence: 'turn_answer_path_visible' };
  if (/\[(?:Pasted (?:Content|text)[^\]]*)\]/i.test(lines.slice(-12).join('\n'))) return { state: 'possible_input_pending', evidence: 'collapsed_paste_marker_since_send' };
  return { state: runtime.state === 'idle' ? 'input_clear_idle' : 'unknown', evidence: runtime.reason || 'ambiguous_screen' };
}

async function resendCurrentPrompt({ sid, kind, prompt, promptHeader, timing, allowRewrite = true, submissionReceipt }) {
  const native = (_deps.sessionManager.getNativeSession?.(sid) || _deps.sessionManager.getNativeCodex?.(sid));
  if (native) {
    await native.reconcile();
    return {ok:false,mode:'none',reason:'native-resend-requires-review',
      message:'已核对 Codex 原生状态；不会自动重发结果不明的消息，请检查当前轮次。'};
  }
  const { sessionManager } = _deps;
  if (sessionManager.getNativeClaude?.(sid)
      || sessionManager.getSession?.(sid)?.runtimeBackend === 'claude-stream-json') {
    return { ok: false, mode: 'none', reason: 'native-reconciliation-required' };
  }
  kind = resolveRuntimeKind(sessionManager, sid, kind);
  if (!prompt) return { ok: false, reason: 'no_prompt' };
  // 「补发」会直接写正文或补回车，不走发送队列里的检查：停在 WeLink 连接页时同样不动。
  if (isCodeAgentKind(kind) && await sessionManager.welinkAtPage?.(sid)) {
    const message = require('./codeagent-input-guard').WELINK_PAGE_MESSAGE;
    return { ok: false, mode: 'none', reason: 'welink-page', message, detail: message };
  }
  if (submissionReceipt) {
    if (submissionReceipt.status === 'content-mismatch') return { ok: false, mode: 'none', reason: 'content-mismatch' };
    if (submissionReceipt.started) return { ok: true, mode: 'already-submitted' };
    const live = createLivePtyRuntimeObserver(sessionManager, sid, kind);
    const probe = { baselineLength: 0, liveCandidate: null, ringCandidate: null };
    try {
      if (!live) return { ok: false, mode: 'none', reason: 'input-state-unavailable' };
      await live.probe(probe);
      if (submissionReceipt.status === 'content-mismatch') return { ok: false, mode: 'none', reason: 'content-mismatch' };
      if (submissionReceipt.started) return { ok: true, mode: 'already-submitted' };
      const promptLine = hasPromptInInputLine(probe.lastLiveScreen || probe.lastLiveLines, prompt);
      // Rewriting an uncertain input can duplicate a submitted message or
      // append another copy in Claude. Only recover a visible pending input.
      // A collapsed marker hides the text; matching its size alone cannot
      // distinguish another draft. Leave ambiguous/multiline input to the user.
      if (!promptLine) {
        return { ok: false, mode: 'none', reason: 'input-state-unconfirmed' };
      }
      sessionManager.writeToSession(sid, '\r');
      const ackMs = Math.max(20, Number(_deps.agentTurnStartRecoveryMs) || 6000);
      await waitForAgentWorkStart(submissionReceipt, sessionManager, sid, kind, ackMs, probe, live);
      return { ok: submissionReceipt.started, mode: 'enter_only',
        ...(submissionReceipt.started ? {} : { reason: submissionReceipt.status === 'content-mismatch'
          ? 'content-mismatch' : 'unconfirmed' }) };
    } finally { live?.dispose(); }
  }
  const buf = sessionManager.getSessionBuffer(sid) || '';
  // 仅取最近 ~1024 字符（约一屏 PTY 输出，覆盖 CLI 输入框；
  //   太大会包含上一轮 Claude 回答里复述的 promptHeader → 误判 enter_only 发空 \r）
  const tail = buf.slice(-1024);
  const inInputBox = !!(promptHeader && promptHeader.length > 0 && tail.includes(promptHeader));

  const before = sessionManager.getGroupChatLastActivity(sid);
  let mode;
  const submitTries = isCodexCliKind(kind) ? 3 : 1;
  const rewriteSettleMs = isCodexCliKind(kind) ? 500 : ((timing && timing.ENTER_RETRY_GAP_MS) || 150);
  if (inInputBox) {
    mode = 'enter_only';
    await writeSubmitFallbackSignals(sessionManager, sid, kind, submitTries, (timing && timing.ENTER_RETRY_GAP_MS) || 150);
  } else {
    if (!allowRewrite) return { ok: false, mode: 'none', reason: 'rewrite_not_authorized' };
    mode = 'rewrite_full';
    await clearCodexInputLine(sessionManager, sid, kind);
    if (isClaudeFamily(kind) || isCodexCliKind(kind)) {
      // 2026-09-03：这条以前走 writePromptToSession —— 对 Claude 就是"裸写整段 +
      //   150ms + \r"，正是本次要修掉的那套开环时序。补发是这个 bug 的**恢复路径**，
      //   它自己再踩一次同一个坑就毫无意义，所以改走与主路径同一套分块 + 自适应 settle。
      const baselineMarker = snapshotPasteMarker(sessionManager, sid);
      await writeBracketedPaste(sessionManager, sid, prompt, { inlinePieces: isClaudeFamily(kind) });
      require('./codex-pty-input').flushCodexPasteInput(sessionManager,sid,kind,prompt);
      noteSubmittedPrompt(sid, kind, prompt);
      await waitForPasteSettled({
        sessionManager,
        sid,
        settleMs: computeSettleMs(String(prompt || '').length),
        baselineMarker,
      });
    } else {
      const actualPrompt = await writePromptToSession(sessionManager, sid, prompt, kind);
      noteSubmittedPrompt(sid, kind, actualPrompt);
      await new Promise(r => setTimeout(r, rewriteSettleMs));
    }
    await writeSubmitFallbackSignals(sessionManager, sid, kind, submitTries, (timing && timing.ENTER_RETRY_GAP_MS) || 150);
  }
  await new Promise(r => setTimeout(r, isCodexCliKind(kind) ? 1500 : ((timing && timing.POST_ENTER_VERIFY_MS) || 500)));
  const after = sessionManager.getGroupChatLastActivity(sid);
  const verified = after !== before;
  void kind;
  return { ok: verified, mode, ...(verified ? {} : { reason: 'verify_failed' }) };
}

// ---------------------------------------------------------------------------
// checkHostShellTakeover — host-shell prompt 心跳检测
//   FIX-D（2026-05-01）：CLI 自我退出（Codex 自动更新 / Gemini OAuth 异常 /
//     Claude 内部 panic 等）后 PTY 控制权回到宿主 shell（PowerShell / bash），但 PTY 进程
//     本身没退，markProcessExit 不会触发。watcher 因此只能等 5min 硬 timeout。
//   解决：每 10s 检查 PTY ring buffer 末尾是否回到宿主 shell prompt，连续 2 次命中视为
//     CLI 已死，立即 markProcessExit。核心检测函数已抽到 core/host-shell-detector.js
//     方便单测。
function checkHostShellTakeover(sid) {
  if (_deps.sessionManager.getNativeClaude?.(sid)) return false;
  const { sessionManager } = _deps;
  return detectHostShellTakeover(sessionManager.getSessionBuffer(sid));
}

module.exports = {
  codexLoginScreen,
  KIMI_TRUST_MESSAGE,
  serveFallbackRetryOptions,
  SERVE_FALLBACK_HANDOVER: SERVE_HANDOVER,
  drainSubmission: sid => promptSubmissionQueues.get(sid)?.catch(() => {}) || Promise.resolve(),
  init,
  waitCliReady,
  logStartupBlock,
  terminalTailLines,
  sendToPty,
  openCodeAgentCommands,
  codeAgentInputAction,
  cancelPendingModelSubmissions,
  extractStreamingText,
  cleanBufLen,
  checkHostShellTakeover,
  _private: { writePromptToSession, writeSubmitSignal, clearCodexInputLine, visibleChoiceMenu },
  _autoRecoverSend,           // 新增（测试 + 同模块调用）
  inspectPromptSubmissionState,
  inspectNotReceivedScreen,
  resendCurrentPrompt,         // 新增（main.js IPC handler 调用）
};
