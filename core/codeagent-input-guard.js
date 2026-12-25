'use strict';

const { isCodeAgentKind } = require('./ai-kinds');
const { getSessionRuntimeTruth } = require('./session-runtime-truth');
const CODEAGENT_STOP_ESC_GAP_MS = 300;
const CODEAGENT_RECOVER_WAIT_MS = 3000;
const CODEAGENT_INPUT_POLL_MS = 100;
const CODEAGENT_INPUT_READ_WAIT_MS = 1000;
const CODEAGENT_MENU_CLOSE_WAIT_MS = 1000;
// 选了「Yes, I accept」后 CLI 要再过一会儿才画出输入框。
const CODEAGENT_BYPASS_ACCEPT_WAIT_MS = 5000;
const CODEAGENT_INPUT_RESIDUAL = 'codeagent-input-residual';
const WELINK_PAGE_MESSAGE = '终端正停在 WeLink 连接页，这条没有发出。请先点「后台」，按 Esc 回到输入框再发；已经在输入框的，过 1 分钟再发一次即可。';
const welinkPageRefusal = () => ({ ok: false, notSent: true, code: 'welink-page', error: 'welink-page', reason: WELINK_PAGE_MESSAGE, message: WELINK_PAGE_MESSAGE });
const USER_TYPING_MESSAGE = '终端里刚有手动输入，本条消息未发送；处理完再发送';
const CODEAGENT_CLEAR_CONFIRM_MS = 2000;
const CODEAGENT_CLEAR_ROUNDS = 5;
// 每批最多按 20 组「Ctrl+U + 退格」（40 个键）：卡死的 CLI 或认不出的浮层上也只砸进有限的几个键（#1372 P1-3）。
const CODEAGENT_CLEAR_MAX_PAIRS = 20;
// 清残留用的两次 Esc（#1381/#1410）：第 1 次后先等这么久，再用这么短的时限快速复检一次，才按第 2 次；
// 两段加起来不超过约 300ms（停止流程实测 300ms 间隔的两次 Esc 能被 CodeAgent 认成「连按两次」），不和停止流程共用常量。
const CODEAGENT_CLEAR_ESC_GAP_MS = 100;
const CODEAGENT_CLEAR_ESC_READ_MS = 200;
const REWIND_MENU_RE = /^\s*(?:[│┃]\s*)?Rewind to message\b/i;
const UNRECOGNIZED_LOG_MS = 10 * 60_000;
const controllers = new WeakMap();

function choiceMenuOpen(lines) {
  return !!require('./choice-menu-screen').detectChoiceMenu(lines)
    || lines.some(line => /^\s*(?:[│┃]\s*)?Rewind to message\b/i.test(line));
}

// Read only the current editor, never transcript/output text above it. The same
// xterm screen mirror is used by the built-in-command entry point.
// 草稿在输入区里占几行：从「>」那行数到最后一行有字的行，中间的空行也算（不 trim 掉）。
// opentui 的输入框是固定高度、下面垫着空行，那些垫行不算；末行空白（光标停在空的下一行）由 clear() 第一批没进展时补按处理（#1372 P1-3）。
function inputRows(lines) {
  const at = lines.findLastIndex(line => /^\s*(?:[│┃]\s*)?[─\s]*[❯›>]/.test(line));
  if (at < 0 || !/^\s*[│┃]/.test(lines[at])) return 1;
  const submit = require('./pty-prompt-submit');
  const right = submit.codeAgentBoxRight(lines, at);
  let rows = 1, i = 1;
  for (const line of lines.slice(at + 1)) {
    if (!/^\s*[│┃]/.test(line) || submit.codeAgentBoxEnd(line)) break;
    i++;
    if (submit.codeAgentBoxRowText(line, right).trim()) rows = i;
  }
  return rows;
}
function inputSnapshot(lines) {
  const picker = require('./codeagent-model-picker');
  if (!picker.promptInputAvailable(lines)) return { state: 'unknown', text: '' };
  const at = lines.findLastIndex(line => /^\s*(?:[│┃]\s*)?[─\s]*[❯›>]/.test(line));
  if (at < 0) return { state: 'unknown', text: '' };
  const submit = require('./pty-prompt-submit');
  // 每行只取左右框线之间（框右边的会话信息栏不是草稿，2026-11-30 热修，见 pty-prompt-submit codeAgentBoxRowText）。
  const right = submit.codeAgentBoxRight(lines, at);
  const boxed = /^\s*[│┃]/.test(lines[at]);
  const prompt = /^\s*[─\s]*[❯›>]\s?/;
  const first = (boxed ? submit.codeAgentBoxRowText(lines[at], right).replace(prompt, '')
    : lines[at].replace(prompt, '').replace(/\s*[│┃]\s*$/, '')).trim();
  const state = submit.codeAgentInputState(lines, '');
  if (state === 'empty') return { state: 'empty', text: '' };
  // 整个输入区都要看（2026-11-29 审查 P1）：首行「> 」空着、下面几行还有草稿，不能判成空。框里的空行照常保留。
  // 占位只在编辑区为空时画：首行是占位（含窄终端折行、截断的占位），下面折下来的快捷键提示不是草稿（Issue #46）。
  if (submit.codeAgentPlaceholderRow(first)) return { state: 'empty', text: '' };
  const body = [first];
  for (const line of lines.slice(at + 1)) {
    if (!/^\s*[│┃]/.test(line) || submit.codeAgentBoxEnd(line)) break;
    body.push(submit.codeAgentBoxRowText(line, right).replace(/^\s/, '').trimEnd());
  }
  const text = body.join('\n').trim();
  if (!text) return { state: 'empty', text: '' };
  return { state: 'nonempty', text };
}

function recoveryText(snapshot, previous) {
  const shown = String(snapshot.text || '');
  const squash = text => String(text).replace(/\s+/g, ' ').trim();
  const a = squash(shown).replace(/(?:…|\.\.\.)$/, ''), b = squash(previous?.text || '');
  const folded = /^\s*\[Pasted (?:text|content)\b/i.test(shown);
  const matches = a && b && (b.startsWith(a) || a.startsWith(b));
  if (previous && (folded || matches)) return { text: previous.text, skill: previous.skill || null, incomplete: false };
  return { text: shown, skill: null, incomplete: true };
}

function createCodeAgentInputGuard(manager, {
  openScreen = (sid) => require('./codeagent-model-picker').openSessionScreen(manager, sid),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout,
  stopDiagnose = require('./codeagent-stop-log').recordCodeAgentStop,
  diagnose = (event, fields = { reason: 'target-check-failed', stage: 'before-send', sendBlocked: false }) => {
    try {
      const fs = require('node:fs'), path = require('node:path');
      const dir = path.join(require('./data-dir').getHubDataDir(), 'logs');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'codeagent-input.log');
      if (fs.existsSync(file) && fs.statSync(file).size > 256 * 1024) fs.renameSync(file, file + '.1');
      fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), event, ...fields }) + '\n');
    } catch { /* A failed diagnostic must not prevent a prompt submission. */ }
  },
} = {}) {
  const previous = new Map(), blocked = new Map(), stopping = new Set();
  // 认不出终端输入框、但这次发送照常放行（sendBlocked=false）只是读屏没对上，不是故障（Issue #17：一位同事一天累计 150 条，
  // 每条 Issue 的「近期报错」都被它占位）。记成 input-frame-unrecognized（不带 failed 字样，反馈摘要不再当报错），
  // 同一会话同一阶段 10 分钟只记一条；真拦下发送的、超时和读屏出错仍按 input-read-failed 记。
  const unrecognizedAt = new Map();
  const readFailed = (sid, fields) => {
    if (fields.reason !== 'frame-unrecognized' || fields.sendBlocked) return diagnose('input-read-failed', fields);
    const key = `${sid}|${fields.stage}`, at = now(), last = unrecognizedAt.get(key);
    if (last && at - last < UNRECOGNIZED_LOG_MS) return;
    unrecognizedAt.set(key, at);
    if (unrecognizedAt.size > 200) unrecognizedAt.delete(unrecognizedAt.keys().next().value);
    diagnose('input-frame-unrecognized', fields);
  };
  // 「仍然发送」（2026-11-30 热修）：用户在「终端输入框未能清空」提示上点了它，这个会话 15 秒内的下一次发送不再因残留拦下。
  const userTyped = sid => { try { return !!require('./codeagent-model-picker').userInputSince(sid, now() - 5000); } catch { return false; } };
  const forced = new Map();
  const forceActive = sid => { const until = forced.get(sid); if (until && until.session === sessionKey(sid) && now() < until.at) return true; forced.delete(sid); return false; };
  // SessionManager.getSession returns a fresh public copy on every call. The
  // internal entry identifies a live PTY across those copies and changes on restart.
  const sessionKey = sid => {
    const entry = manager.sessions?.get?.(sid);
    if (entry) return entry.pty || entry;
    const info = manager.getSession(sid);
    return info ? JSON.stringify([sid, info.kind, info.createdAt, info.startedAt, info.pid, info.codeagentPoolAccount]) : null;
  };
  const session = sid => {
    const s = manager.getSession(sid);
    if (!s || !isCodeAgentKind(s.kind) || ['claude-stream-json', 'codex-app-server', 'acp'].includes(s.runtimeBackend)) throw new Error('当前会话不是可用的 CodeAgent 终端会话');
    return s;
  };
  // sendBlocked marks immediate refusal; retried reads do not decide the eventual send.
  // given：已经打开的屏幕镜像（两次 Esc 之间复用，不重放整段终端记录，#1419 P2）；用完由调用方关。
  async function read(sid, timeoutMs = CODEAGENT_INPUT_READ_WAIT_MS, inspectScreen = false, stage = 'inspect', sendBlocked = false, given = null) {
    session(sid);
    let screen, timer, expired = false, reason = 'open-screen-failed';
    try {
      const operation = (async () => {
        screen = given || await openScreen(sid); reason = 'screen-read-failed';
        if (expired) { if (!given) screen.dispose(); throw new Error('input-read-timeout'); }
        const lines = await screen.lines(); reason = 'frame-inspection-failed'; const input = inputSnapshot(lines);
        return inspectScreen ? { ...input, rows: inputRows(lines), menu: choiceMenuOpen(lines), welinkMenu: require('./welink-native/link-detector').isWelinkMenu(lines), rewind: lines.some(line => REWIND_MENU_RE.test(line)), modelMenu: require('./codeagent-model-picker').modelDialogVisible(lines), bypass: require('./claude-trust-dialog').detectBypassWarningInLines(lines),
          screenState: require('./terminal-runtime-state').classifyTerminalRuntime(session(sid).kind, lines).state } : input;
      })();
      const snapshot = await Promise.race([operation, new Promise((_, reject) => {
        timer = setTimer(() => { expired = true; if (!given) screen?.dispose(); reject(new Error('input-read-timeout')); }, Math.max(1, timeoutMs));
      })]);
      if (!inspectScreen && snapshot.state === 'unknown') throw new Error('input-frame-unknown');
      return snapshot;
    } catch (error) {
      readFailed(sid, { reason: expired ? 'timeout' : error?.message === 'input-frame-unknown' ? 'frame-unrecognized' : reason, stage, sendBlocked });
      return { state: 'unknown', text: '', readFailed: true };
    } finally { clearTimer(timer); if (!given) screen?.dispose(); }
  }
  // 与 session-manager 启动时一致：权限档为空落到缺省 bypassPermissions。
  const bypassSession = sid => {
    const mode = manager.getSession(sid)?.permissionMode;
    return !mode || mode === 'bypassPermissions';
  };
  async function closeMenu(sid, snapshot) {
    // 「Bypass Permissions mode」警告框：Esc 等于「No, exit」，关不掉。只有会话本来就按 bypass 档启动
    // （权限档为空即 Hub 缺省 bypass，或明确选了 bypassPermissions）才替用户选「Yes, I accept」
    // （core/claude-trust-dialog.js detectBypassWarningInLines）；其它档照旧按 Esc / 拒发。
    const accept = !!snapshot.bypass && bypassSession(sid);
    // 非 bypass 档却出现这个框：Esc 等于退出，一个键都不按，拒发并请用户到终端处理。
    if (snapshot.bypass && !accept) return { ok: false, notSent: true, code: 'codeagent-menu-open', message: '终端里有未关闭的菜单，请到终端确认' };
    if (!snapshot.menu && !accept) return { ok: true, snapshot };
    if (accept) {
      diagnose('bypass-warning-accepted', { stage: 'menu-close', sendBlocked: false });
      for (const [index, key] of snapshot.bypass.keys.entries()) { if (index) await sleep(80); manager.writeToSession(sid, key); }
    } else manager.writeToSession(sid, '\x1b');
    const deadline = now() + (accept ? CODEAGENT_BYPASS_ACCEPT_WAIT_MS : CODEAGENT_MENU_CLOSE_WAIT_MS);
    do {
      await sleep(CODEAGENT_INPUT_POLL_MS);
      const after = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'menu-close');
      if (!after.readFailed && !after.menu && !(accept && after.bypass) && (after.state !== 'unknown' || after.screenState === 'running')) return { ok: true, snapshot: after };
    } while (now() < deadline);
    return { ok: false, notSent: true, code: 'codeagent-menu-open', message: '终端里有未关闭的菜单，请到终端确认' };
  }
  function describe(sid, snapshot) {
    if (snapshot.state !== 'nonempty') return { ok: true, input: null, readFailed: snapshot.readFailed === true };
    const saved = blocked.get(sid);
    const token = saved?.text === snapshot.text && saved.session === sessionKey(sid) ? saved.token : require('node:crypto').randomUUID();
    blocked.set(sid, { token, text: snapshot.text, session: sessionKey(sid) });
    const last = previous.get(sid);
    return { ok: false, notSent: true, code: CODEAGENT_INPUT_RESIDUAL, error: CODEAGENT_INPUT_RESIDUAL,
      message: '终端输入框有未发送内容，请先处理',
      input: { token, ...recoveryText(snapshot, last?.session === sessionKey(sid) ? last : null) } };
  }
  async function clear(sid, token) {
    // 带上输入区行数和菜单状态一起读（#1372 P1-3）：行数按屏幕上真实占的行算，有菜单时一个键都不按。
    const snapshot = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'clear', true), saved = blocked.get(sid);
    if (snapshot.state === 'empty') { blocked.delete(sid); return { ok: true }; }
    if (!saved || token !== saved.token || saved.session !== sessionKey(sid) || snapshot.state !== 'nonempty' || snapshot.text !== saved.text
        || snapshot.menu || snapshot.modelMenu || snapshot.bypass) return { ...describe(sid, snapshot), ok: false, message: '终端输入已变化或无法确认，请重新取回' };
    // 多行草稿要逐行删（负责人 #1341/#1372，Issue #928）：实测 Claude Code（CodeAgent 同源）一次 Ctrl+U 只删光标所在一行；
    // 删换行在不同编辑框上不一样（Claude Code 行首再按 Ctrl+U，readline 类要退格）。所以每行按一组「Ctrl+U + 退格」：
    // 两种编辑框都至少删掉一行，多按在空输入框上不起作用。单行没有空行时只按 1 次 Ctrl+U（和原来一样）。
    // 每批组数 = 输入区屏幕行数 + 1（含空行、末行空白），单批不超过 CODEAGENT_CLEAR_MAX_PAIRS 组，最多 CODEAGENT_CLEAR_ROUNDS 批。
    // 每批前复检：有菜单、模型菜单、权限警告框，或用户 5 秒内在终端按过键，就停手不按（#1372 P1-2/P1-3）。
    // 某批之后文字一字没变就算没进展，不再试，落到人话提示（不按长度比：滚动的输入区新露出的行可能更长）。
    let current = snapshot.text, rows = snapshot.rows || String(current).split('\n').length;
    // 绿区真机（#1381）：停止后 CodeAgent 放回输入框的是 Hub 发出的整段提示（几十行），光标停在最前面，
    // Ctrl+U / 退格都是往前删、删不动；CodeAgent 输入框连按两次 Esc 整框清空、与光标位置无关（实测 3 行草稿一次清空）。
    // 所以多行先按 Esc、隔 300ms 再按 Esc；单行仍先按 1 次 Ctrl+U（和原来一样），没进展再按两次 Esc。
    // 两次 Esc 后若冒出回退菜单（Rewind to message），按停止流程同样的办法关掉（closeMenu）。都不行才退回成组按键。
    // CLI 在跑或在等用户确认（权限框、[y/N]）时，Esc 会打断这一轮或拒掉审批（#1410 审查 P0-1）：
    // 屏幕判断、回合标记、运行状态三个信号任一说在等，一个键都不按；任一说在跑，不按 Esc（只用往前删的键）。
    let why = '';
    const runtime = frame => {
      const truth = getSessionRuntimeTruth(manager.getSession(sid)).state, turn = manager.isAgentTurnActive?.(sid) === true;
      why = 'screen=' + (frame.screenState || '-') + ' truth=' + (truth || '-') + ' turn=' + turn;
      if (frame.screenState === 'waiting' || truth === 'waiting') return 'waiting';
      if (frame.screenState === 'running' || truth === 'running' || turn) return 'running';
      return 'idle';
    };
    const busyStop = () => { diagnose('input-clear-failed', { reason: 'cli-waiting', stage: 'clear', sendBlocked: true });
      return { ok: false, notSent: true, code: 'codeagent-menu-open', message: '终端里在等你确认，本条消息未发送；处理完再发送' }; };
    if (runtime(snapshot) === 'waiting') return busyStop();
    const key = sessionKey(sid);
    const plan = rows <= 1 && !String(current).includes('\n') ? ['ctrl-u', 'esc'] : ['esc'];
    let last = null, escAllowed = runtime(snapshot) === 'idle';
    for (let step = 0; step < plan.length + CODEAGENT_CLEAR_ROUNDS; step++) {
      const kind = plan[step] || 'pairs';
      if (step > 0) {
        let frame = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'clear-recheck');
        // 两次 Esc 后只自动关「回退到某条消息」菜单；权限框、选择框、模型菜单一律不按 Esc，停手（#1410 审查 P0-1）
        if (frame.rewind && frame.menu && !frame.bypass && !frame.modelMenu && last === 'esc' && !userTyped(sid)) {
          const closed = await closeMenu(sid, frame);
          if (!closed.ok) return closed;
          frame = closed.snapshot;
        }
        if (frame.state === 'empty' && !frame.menu) { blocked.delete(sid); return { ok: true, rounds: step }; }
        if (frame.menu || frame.modelMenu || frame.bypass || frame.readFailed || frame.state !== 'nonempty') break;
        const mode = runtime(frame);
        if (mode === 'waiting') return busyStop();
        escAllowed = mode === 'idle';
        // 成组按键之后文字一字没变才算没进展；Ctrl+U、两次 Esc 没进展照样往下试
        if (frame.text === current && last === 'pairs') break;
        current = frame.text; rows = frame.rows || String(current).split('\n').length;
      }
      if (kind === 'esc' && !escAllowed) { diagnose('input-clear-esc-skipped', { reason: why, stage: 'clear', sendBlocked: false }); continue; }
      if (userTyped(sid)) return { ok: false, notSent: true, userTyping: true, message: USER_TYPING_MESSAGE };
      if (kind === 'esc') {
        // 先打开屏幕镜像再按第 1 次 Esc：镜像之后跟着终端输出走，两次 Esc 之间只读一下当前画面，
        // 不再重放整段终端记录（长记录重放超过 200ms 就会读屏失败、白白放弃这条路，#1419 P2）。打不开就不按 Esc。
        let mirror = null, openTimer, timedOut = false;
        const opening = Promise.resolve().then(() => openScreen(sid));
        try {
          mirror = await Promise.race([opening, new Promise((_, reject) => {
            openTimer = setTimer(() => { timedOut = true; reject(new Error('open-timeout')); }, CODEAGENT_INPUT_READ_WAIT_MS); })]);
        } catch {
          readFailed(sid, { reason: 'open-screen-failed', stage: 'clear-esc-open', sendBlocked: false });
          // 超时之后镜像才打开：没人再用它，晚到的也要关掉，免得一直挂着终端输出监听（#1430 P2）
          if (timedOut) opening.then(late => { try { late?.dispose(); } catch { /* ignore */ } }, () => {});
        }
        finally { clearTimer(openTimer); }
        if (!mirror) continue;
        try {
          manager.writeToSession(sid, '\x1b');
          last = kind;
          // 两次 Esc 之间复检（#1410 审查 P1-1）：会话换了、用户开始按键、已经空了、开始跑 / 在等确认 / 冒出菜单，都不按第 2 次
          await sleep(CODEAGENT_CLEAR_ESC_GAP_MS);
          if (sessionKey(sid) !== key) return { ok: false, notSent: true, message: '会话已变化' };
          if (userTyped(sid)) return { ok: false, notSent: true, userTyping: true, message: USER_TYPING_MESSAGE };
          const mid = await read(sid, CODEAGENT_CLEAR_ESC_READ_MS, true, 'clear-esc-mid', false, mirror);
          if (mid.state === 'empty' && !mid.menu && !mid.readFailed) { blocked.delete(sid); return { ok: true, rounds: step + 1 }; }
          if (mid.menu || mid.modelMenu || mid.bypass || mid.readFailed || runtime(mid) !== 'idle') {
            if (runtime(mid) === 'waiting') return busyStop();
            break;
          }
          manager.writeToSession(sid, '\x1b');
        } finally { try { mirror.dispose(); } catch { /* ignore */ } }
      } else manager.writeToSession(sid, kind === 'ctrl-u' ? '\x15' : '\x15\x7f'.repeat(Math.min(CODEAGENT_CLEAR_MAX_PAIRS, rows + 1)));
      last = kind;
      // 高负载时 CLI 重画慢，800ms 偏紧（2026-11-30 热修放宽到 2s）。
      const deadline = now() + CODEAGENT_CLEAR_CONFIRM_MS;
      let after = null;
      do {
        await sleep(CODEAGENT_INPUT_POLL_MS);
        // 两次 Esc 之后连菜单一起看：清空了但冒出菜单时不能算好，交给下一步复检
        after = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, kind === 'esc', 'clear-confirm');
        if (after.menu) break;
        if (after.state === 'empty') { blocked.delete(sid); return { ok: true, rounds: step + 1 }; }
      } while (now() < deadline);
      if (after?.state !== 'nonempty' && kind !== 'esc') break;
      if (kind === 'pairs' && after.text === current) break;
    }
    diagnose('input-clear-failed', { reason: 'residual-after-clear', stage: 'clear', sendBlocked: true });
    return { ok: false, notSent: true, message: '尚未确认终端输入已清空，请到终端确认' };
  }
  return {
    diagnose,
    async inspect(sid) { return describe(sid, await read(sid)); },
    async check(sid, options = {}) {
      // 终端停在 WeLink 连接页：回车等于替用户确认，空格会断开已连的助手，Esc 会关掉他正在扫的码。所以排在一切按键之前，
      // 用户发送、选完模型后补查、群聊和组队派工都经过这里。认不出的画面最多拦 1 分钟（link-detector UNSURE_MAX_MS），当场返回原因，不等。
      if (typeof manager.welinkAtPage === 'function' && await manager.welinkAtPage(sid)) return welinkPageRefusal();
      if (options.preserveInput === true) {
        const frame = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'check-preserve-input', true);
        if (frame.menu && frame.welinkMenu) return welinkPageRefusal();
        // Early checks may precede the first editor frame. Only the existing
        // readiness wait may pass this state; the final pre-write check cannot.
        if (options.allowUnready === true && frame.state === 'unknown' && !frame.readFailed && !frame.menu)
          return { ok: true, input: null, pendingReady: true };
        if (frame.menu || frame.readFailed || frame.state === 'unknown') return {
          ok: false, notSent: true, code: CODEAGENT_INPUT_RESIDUAL, error: CODEAGENT_INPUT_RESIDUAL,
          message: '终端输入状态尚未确认或有待处理菜单，团队消息未发送；请先到会话核对',
        };
        return describe(sid, frame);
      }
      let snapshot;
      if (!options.skipMenuClose) {
        const frame = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'check');
        // 没记到打开过程（如鼠标点选补全）的 WeLink 首次菜单：同样不替用户按 Esc 关掉。
        if (frame.menu && frame.welinkMenu) return welinkPageRefusal();
        // 模型菜单（含「Switch model?」）交给发送前检查（codeagent-model-picker beforePrompt）统一处理：那里有
        // 「用户 5 秒内按过键不碰」、运行态与代次守卫、多次 Esc 补救和进度显示（审查 P1-1：这里先按一下 Esc、1 秒没关就拒发，截胡了它）。
        if (frame.menu && frame.modelMenu && !frame.bypass) snapshot = frame;
        else {
          // 其余菜单：用户刚在终端里按过键（可能正在里面选）就不替他按 Esc，直接说明（审查 P1-1）。
          if (frame.menu && !frame.bypass && require('./codeagent-model-picker').userInputSince(sid, now() - 5000))
            return { ok: false, notSent: true, code: 'codeagent-menu-open', message: '终端里有你正在操作的菜单，本条消息未发送；处理完再发送' };
          const closed = await closeMenu(sid, frame);
          if (!closed.ok) return closed;
          snapshot = closed.snapshot;
        }
      } else snapshot = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, false, 'check');
      if (snapshot.state === 'unknown' && !snapshot.readFailed) {
        readFailed(sid, { reason: 'frame-unrecognized', stage: 'check', sendBlocked: false }); snapshot = { state: 'unknown', text: '', readFailed: true };
      }
      const result = describe(sid, snapshot);
      if (!result.input) return result;
      // 用户点了「仍然发送」：不按 Ctrl+U、不等清空，直接放行。一次发送要过两三道检查，15 秒窗口内都放行，到期自动失效。
      if (forceActive(sid)) {
        blocked.delete(sid);
        diagnose('input-residual-forced', { reason: 'user-force-send', stage: 'check', sendBlocked: false });
        return { ok: true, forced: true };
      }
      // 用户 5 秒内刚在终端里亲手打过字：那是他正在写的草稿，不替他删（#1372 P1-2），这条先不发。
      if (userTyped(sid)) return { ok: false, notSent: true, code: CODEAGENT_INPUT_RESIDUAL, error: CODEAGENT_INPUT_RESIDUAL, userTyping: true, message: USER_TYPING_MESSAGE };
      const cleared = await clear(sid, result.input.token);
      if (!cleared.ok && cleared.code === 'codeagent-menu-open') return cleared;
      if (!cleared.ok) return { ok: false, notSent: true, code: CODEAGENT_INPUT_RESIDUAL, error: CODEAGENT_INPUT_RESIDUAL,
        ...(cleared.userTyping ? { userTyping: true, message: USER_TYPING_MESSAGE } : { message: '终端输入框未能清空，请到终端确认后再发送' }) };
      // The history receives only readable editor text, never a guessed original
      // behind a collapsed paste marker. This is an IPC event, not a body log.
      const text = /\[Pasted (?:text|content)\b/i.test(snapshot.text) ? '' : snapshot.text;
      manager.emit?.('codeagent-input-cleared', { sessionId: sid, text });
      return { ok: true };
    },
    clear,
    allowOnce(sid) {
      session(sid);
      for (const id of forced.keys()) if (!manager.getSession(id)) forced.delete(id);
      forced.set(sid, { at: now() + 15000, session: sessionKey(sid) }); return { ok: true }; },
    remember(sid, text, skill) {
      for (const id of previous.keys()) if (!manager.getSession(id)) { previous.delete(id); blocked.delete(id); }
      previous.set(sid, { session: sessionKey(sid), text: String(text), skill: skill ? { name: skill.name, installedAt: skill.installedAt } : null });
    },
    async stop(sid, options = {}) {
      const target = manager.getSession(sid);
      const mainState = getSessionRuntimeTruth(target).state;
      const stopId = require('node:crypto').randomUUID();
      let preRunning = 'unknown', decision, escSent = 0, rewindMenuClosed = false;
      const log = (event, fields = {}) => stopDiagnose({ at: new Date(now()).toISOString(), sessionId: sid, stopId,
        branch: options.branch || 'external', rendererState: options.rendererState || 'unknown', mainState,
        preRunning, decision, escSent, rewindMenuClosed, event, ...fields });
      log('requested', { queuePending: options.queuePending === true, queueWaitMs: 0 });
      try { session(sid); } catch (error) { log('rejected'); throw error; }
      const targetKey = sessionKey(sid);
      const entry = manager.sessions?.get?.(sid);
      if (mainState === 'dormant' || ['dormant', 'closed', 'exited'].includes(target.status)
          || entry?.confirmedExit || entry?.pty === null || entry?.pty?.closed === true || entry?.pty?.exitCode != null) {
        log('rejected');
        return { ok: false, code: 'codeagent-already-idle', message: '回答已结束' };
      }
      if (stopping.has(sid)) return { ok: false, message: '正在停止，请稍候' };
      stopping.add(sid);
      try {
        if (options.cancelPending?.()) {
          log('finished');
          return { ok: true, stopRequested: true, notSent: true };
        }
        const before = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'stop-before');
        preRunning = before.screenState === 'running' && !before.menu ? 'running'
          : !before.readFailed && !before.menu && before.screenState === 'idle' ? 'idle' : 'unknown';
        decision = preRunning === 'running' ? 'screen-running' : preRunning === 'idle' ? 'screen-idle' : 'runtime-fallback';
        if (sessionKey(sid) !== targetKey) { log('rejected'); return { ok: false, message: '会话已变化' }; }
        // 画面认不出时的兜底：主进程 runtimeTruth（只有 Codex 写）或主进程记录的回合进行中（CodeAgent 靠 hook 维护）。
        const runtimeRunning = preRunning === 'unknown'
          && (getSessionRuntimeTruth(manager.getSession(sid)).state === 'running' || manager.isAgentTurnActive?.(sid) === true);
        if (preRunning !== 'running' && !runtimeRunning) {
          log('rejected');
          return { ok: false, code: preRunning === 'idle' ? 'codeagent-already-idle' : 'codeagent-running-unknown',
            message: preRunning === 'idle' ? '回答已结束' : '无法确认是否在回答，请到终端操作' };
        }
        options.beforeEsc?.();
        // Same raw write as terminal-input; no bracketed paste or Enter.
        manager.writeToSession(sid, '\x1b');
        escSent = 1;
        log('esc-first');
        await sleep(CODEAGENT_STOP_ESC_GAP_MS);
        if (sessionKey(sid) !== targetKey) return { ok: false, message: '会话已变化' };
        manager.writeToSession(sid, '\x1b');
        escSent = 2;
        log('esc-second');
        const afterEsc = await read(sid, CODEAGENT_INPUT_READ_WAIT_MS, true, 'stop-after-esc');
        if (afterEsc.menu) {
          const closed = await closeMenu(sid, afterEsc);
          rewindMenuClosed = closed.ok;
          log('menu');
          if (!closed.ok) return closed;
        }
        const deadline = now() + CODEAGENT_RECOVER_WAIT_MS;
        let input = null, readFailed = false, inputState = null, lastState = mainState, changed = false;
        do {
          if (sessionKey(sid) !== targetKey) { log('rejected'); return { ok: false, message: '会话已变化' }; }
          const state = getSessionRuntimeTruth(manager.getSession(sid)).state;
          if (state !== lastState) { log('runtime', { mainState: state }); lastState = state; }
          if (lastState !== mainState && !['running', 'unknown', 'starting'].includes(state)) changed = true;
          let snapshot = await read(sid, Math.min(CODEAGENT_INPUT_READ_WAIT_MS, Math.max(1, deadline - now())), true, 'stop-recover');
          if (snapshot.menu) {
            const closed = await closeMenu(sid, snapshot);
            rewindMenuClosed = closed.ok;
            log('menu');
            if (!closed.ok) return closed;
            snapshot = closed.snapshot;
          }
          if (snapshot.state !== inputState) { inputState = snapshot.state; log('input', { inputState }); }
          if (!input && !readFailed) {
            const result = describe(sid, snapshot);
            input = result.input || null; readFailed = result.readFailed === true || snapshot.state === 'unknown';
          }
          if (now() >= deadline) {
            log('finished', { mainState: lastState, runtimeBecameNonRunning: changed, runtimeKnown: mainState !== 'unknown', inputState: inputState || 'unknown' });
            const last = previous.get(sid);
            const prompt = last?.session === targetKey ? { text: last.text, skill: last.skill } : null;
            return { ok: true, stopRequested: true, input, prompt, readFailed };
          }
          await sleep(Math.min(CODEAGENT_INPUT_POLL_MS, deadline - now()));
        } while (true);
      } catch (error) { log('failed'); throw error;
      } finally { stopping.delete(sid); }
    },
  };
}

function codeAgentInputGuard(manager) {
  if (!controllers.has(manager)) controllers.set(manager, createCodeAgentInputGuard(manager));
  return controllers.get(manager);
}

module.exports = { WELINK_PAGE_MESSAGE, welinkPageRefusal, codeAgentInputGuard, createCodeAgentInputGuard, inputSnapshot, inputRows, recoveryText,
  CODEAGENT_STOP_ESC_GAP_MS, CODEAGENT_RECOVER_WAIT_MS, CODEAGENT_INPUT_RESIDUAL };
