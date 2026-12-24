'use strict';
// 完整合同见适配器合同文档）。移植自上游同名文件：去掉「没有宿主时自己按进程树结束」的探针分支（HUB-H 一律由宿主 stopCurrent 停）。
//
// （session-manager buildClaudePtyLaunch）。Claude Code 只能冷接：stream-json 会话不能被终端热附着
// （官方 --bg/attach 不能与 -p 同用），所以交接一律「停一方 → 按进程树结束并核实 →
// 同一个 id 恢复另一方」。研究实测往返 5/5 同 id、0 分叉，终端就绪约 1.9 秒。
//
// 本文件不 require session-manager，只经 ctx 调用宿主能力。
const fs = require('fs');
const path = require('path');
const { readClaudeTranscriptTail, readAfterCursor, humanText } = require('../../claude-native-tail');
const { findNativeClaudeHistory } = require('../../claude-native-history');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STOP_TIMEOUT_MS = 8000;
const GRACEFUL_STOP_MS = 2500;
// 控制器给第 8 步就绪 30 秒上限；这里略短，好让超时原因由适配器说清楚
// Claude 冷接总时限已放宽到 30 秒；这里取 28 秒，先于控制器给出适配器自己的超时原因
// 负载下 Claude 冷启动常超过 28 秒（真机 abc2：启动命令 3 秒回显、Claude 已起，28 秒内没认到就绪被回滚）。
// 改为「60 秒没有任何新输出」才算没起来；一直在输出就继续等，硬上限 90 秒（与控制器 coldClaude 总时限配套）。
const PTY_READY_TIMEOUT_MS = 90000;
const PTY_READY_IDLE_MS = 60000;
const STRUCTURED_READY_TIMEOUT_MS = 28000;

// 结构化（stream-json）下引擎明确拒绝、只能在终端里做的命令。2026-11-29 用 Claude Code 2.1.322 逐条真机探测，
// 下面每条都回「/<命令> isn't available in this environment」。/config（key=value 形式）、/mcp（摘要）、/clear、
// /compact、/context、/cost 在结构化下可用，不在此列。版本升级后新出现的拒绝由 unsupportedResult 按回执识别。
const PTY_ONLY_COMMANDS = new Set(['login', 'logout', 'theme', 'terminal-setup', 'vim', 'resume', 'permissions',
  'status', 'memory', 'hooks', 'exit']);
// 「!命令」判定：用户亲手输入，! 后（可隔一个空格）是 ASCII 命令字符。
function bangCommand(text, source) {
  return source === 'user' && /^\s*! ?[A-Za-z0-9._~\/\-]/.test(String(text || ''));
}
// 终端里的交互式选择器：协议没有对应接口，只能在真实终端里选。
const TERMINAL_PICKERS = new Set(['rewind']);
const UNAVAILABLE_RE = /^\s*\/[\w-]+ isn't available in this environment\.?\s*$/i;

// 停止耗时落盘（诊断目录 channel-claude-stop.jsonl）：控制器超时后只剩一句「未在 8 秒内退出」，靠它看时间花在哪一步
function noteStop(ctx, channel, started, outcome) {
  try {
    const dir = ctx?.dataDir;
    if (!dir) return;
    const file = path.join(dir, 'diagnostics', 'channel-claude-stop.jsonl');
    require('../../log-rotate.js').appendRotating(file, JSON.stringify({ at: new Date(started).toISOString(), sessionId: ctx.sessionId || null, channel,
      elapsedMs: Date.now() - started, ok: !!outcome?.ok, error: outcome?.error || null,
      members: outcome?.members?.length ?? null, trace: outcome?.trace || null }) + '\n');
  } catch { /* 诊断失败不影响交接 */ }
}

// 交接前读出的悬空工具带上参数：控制器按 tool-risk 判能否安全重做（Bash 看 command），没有参数的按有副作用算
function danglingOf(tail) {
  const tool = tail && tail.danglingTool;
  return tool ? { id: tool.id, name: tool.name, ...(tool.input ? { input: tool.input } : {}) } : null;
}

function pidOf(handle) {
  const pid = Number(handle && (handle.pid ?? handle.client?.proc?.pid));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// 终端画面里 Claude 的输入框已经画好、没有挡在前面的对话框。
// ctx.screenText 是累积的终端字节流（去掉控制序列），早先出现过的信任框、登录提示文字会一直留在里面，
// 所以按「最后出现的是谁」判：输入框底栏出现在所有阻断提示之后才算就绪。
// 「bypass permissions on」要带 on：询问框选项「No, keep bypass permissions」里也有 bypass permissions，不能当底栏
const READY_FOOTER_RE = /\? for shortcuts|bypass permissions on|auto mode on|shift\+tab to cycle|accept edits on|plan mode on|manual\s*mode\s*on/gi;
const BLOCKER_RE = /Do you trust the files|Yes, I trust this folder|Yes, I accept|No, exit|not logged in|Please run \/login|Invalid API key|Choose the text style|Syntax theme:|Select login method|Press Enter to continue|Make auto mode your default/gi;
// 账号目录缺 .claude.json 时 Claude 走首次引导：先是主题选择页（回车=保留高亮的当前主题，安全），
// 之后可能有安全须知「Press Enter to continue」（回车即过）；选登录方式页没法替人选，直接判失败。
// 控制器只读可视屏末尾 12 行，标题行常被预览代码挤出去：认标题，也认页尾的「Syntax theme: … (ctrl+t to disable)」
// 与选项「(ANSI colors only)」（真机抓屏，2026-11-30）。
const ONBOARDING_THEME_RE = /Choose the text style that looks best with your terminal|Syntax theme:[^\n]*ctrl\+t to disable|Light mode \(ANSI colors only\)/gi;
const ONBOARDING_CONTINUE_RE = /Press Enter to continue/gi;
const ONBOARDING_LOGIN_RE = /Select login method/gi;
// 「是否把自动模式设为默认权限模式」询问（Claude 2.1.x，真机 2026-11-30）：默认高亮「Yes」，回车会改掉账号的默认权限模式，
// 卡片发来的话也会被这个框吞掉。一律选「No, keep bypass permissions」：光标在 Yes 上就下移，在 No 上就回车。
const AUTO_MODE_ASK_RE = /Make auto mode your default permission mode/gi;
const AUTO_MODE_CURSOR_RE = /❯\s*(?:\d\.\s*)?(Yes,\s*set\s*auto\s*mode|No,\s*keep\s*bypass)/gi;
const ONBOARDING_FAIL = '这个账号还没在终端里完成首次引导（要选登录方式），请在终端里手动走完一次再切换';
function lastIndex(text, re) {
  let at = -1;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) { at = m.index; if (m[0] === '') re.lastIndex++; }
  return at;
}
function ptyScreenReady(text) {
  const screen = String(text || '');
  if (!screen) return false;
  const footer = lastIndex(screen, READY_FOOTER_RE);
  if (footer < 0 || lastIndex(screen, BLOCKER_RE) > footer) return false;
  const tail = screen.slice(Math.max(0, footer - 2000));
  // 手动审批档的底栏在回合进行中也一直显示：同屏还有运行标记就不算就绪。
  if (/^manual/i.test(screen.slice(footer)) && /esc to interrupt|\(running [^)\n]{0,40}hook|… \([^)\n]*\d+s ·/i.test(tail)) return false;
  return /[>❯]\s/.test(tail);
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
// 有上限地等一个 Promise；先完成的那一方胜出，计时器随即清掉（不留挂起的计时器）
function within(promise, ms, onTimeout) {
  let timer;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => { try { resolve(onTimeout()); } catch (error) { reject(error); } }, ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const adapter = {
  kind: 'claude',
  hotAttach: false,
  // 真实终端里认 CLI 进程（F04：退出 / 重新拉起的进程凭据）：claude.exe，或命令行里带 claude 的 node / cmd 外壳。
  cliProcessPattern: /claude/i,
  sharedHost: false,
  terminalWritesWhenAttached: false,
  // 去终端：60 秒无任何输出才算没起来（ready 内判），硬上限 90 秒；与控制器缺省一致，显式声明便于对照合同。
  ptyReadyTimeoutMs: PTY_READY_TIMEOUT_MS,

  nativeId(info) {
    if (!info) return null;
    const live = info.nativeRuntime && info.nativeRuntime.providerSessionId;
    const id = info.ccSessionId || live || info.resumeCCSessionId || null;
    return id && UUID.test(String(id)) ? String(id) : null;
  },

  // 结构化会话对象换绑 id（/clear）时通知宿主。会话侧 claude-native-binding 已经把新 id 同步到 info 和写锁键；
  // 这里给经 startStructured 起的句柄再接一次 ctx.onIdChange（控制器用它同步待发箱）。返回解绑函数。
  bindIdChange(ctx, handle) {
    if (!handle || typeof handle.on !== 'function' || typeof ctx?.onIdChange !== 'function') return () => {};
    if (handle.__channelIdBound) return handle.__channelIdBound;
    const listener = event => {
      try { ctx.onIdChange(event.to, { from: event.from, trigger: event.trigger }); }
      catch (error) { ctx.log?.('id-change-failed', { error: error.message }); }
    };
    handle.on('session-id-changed', listener);
    const off = () => { handle.off?.('session-id-changed', listener); handle.__channelIdBound = null; };
    handle.__channelIdBound = off;
    return off;
  },

  structuredPids(ctx) { const pid = pidOf(ctx?.handle); return pid ? [pid] : []; },
  ptyPids(ctx) { const pid = pidOf(ctx?.handle); return pid ? [pid] : []; },

  // 还不能走结构化的启动（宿主据此把这类会话留在终端）。专用出口与自动换号的会话结构化同样支持（修订 3 C1）。
  // B6 准入（各家同一签名，registry.structuredEligibility 调用）：恢复对象没选定（--continue / 选择器）时先在终端里选
  structuredEligibility(opts = {}) {
    if (opts.useContinue || opts.resumePicker) return { ok: false, reason: '恢复对象还没选定，先在终端里选择' };
    return { ok: true };
  },
  structuredBlockedReason(opts = {}) { return this.structuredEligibility(opts).reason || null; },

  async startStructured(ctx, { resumeId } = {}) {
    const id = resumeId || this.nativeId(ctx?.info) || ctx?.nativeId;
    if (!UUID.test(String(id || ''))) throw new Error('结构化通道需要明确的 Claude 会话 ID');
    const handle = await ctx.relaunchStructured({ resumeId: id, sameIdFallback: true, fork: false });
    this.assertSameId(ctx, id, handle);
    this.bindIdChange(ctx, handle);
    return handle;
  },

  async startPty(ctx, { resumeId } = {}) {
    const id = resumeId || this.nativeId(ctx?.info) || ctx?.nativeId;
    if (!UUID.test(String(id || ''))) throw new Error('终端接管需要明确的 Claude 会话 ID');
    // channelHandoffId：buildClaudePtyLaunch 见到它就强制 --resume <同 id>（没落盘时 --session-id <同 id>），
    // 忽略 fork / --continue / 选择器
    const handle = await ctx.relaunchPty({ resumeId: id, channelHandoffId: id, attach: false });
    this.assertSameId(ctx, id, handle);
    return handle;
  },

  // 只认句柄给出的启动 id（结构化 sessionId、终端 channelLaunchSessionId）；会话信息里的 id 只用来
  assertSameId(ctx, id, handle) {
    const launched = handle?.launch?.sessionId || handle?.sessionId || handle?.channelLaunchSessionId || null;
    const bound = this.nativeId(ctx?.info);
    if (launched && launched !== id) throw new Error(`交接后的会话 id 不一致：${launched} ≠ ${id}`);
    if (bound && bound !== id) throw new Error(`交接后的会话 id 不一致：${bound} ≠ ${id}`);
    if (!launched) throw Object.assign(new Error('拿不到交接后实际启动的 Claude 会话 id，不能确认接的是同一段对话'), { code: 'CLAUDE_LAUNCH_ID_UNKNOWN' });
  },

  // 停结构化 / 终端：先记下整棵进程树（根一退出就找不到它的孩子了），再交宿主停（ctx.stopCurrent：休眠会话、
  // 保留卡片与记录），最后把树里还活着的（Bash、MCP 等子进程）按 PID + 启动时间逐个结束并核实。
  // 研究实测 B2：只结束 claude.exe 时孤儿 Bash 3 次里 2 次继续产生副作用，按树结束后 0 次。
  async stopStructured(ctx, options = {}) { return this.stopChannel(ctx, 'structured', options); },
  async stopPty(ctx, options = {}) { return this.stopChannel(ctx, 'pty', options); },

  async stopChannel(ctx, channel, options = {}) {
    const started = Date.now();
    let outcome = null;
    try { outcome = await this._stopChannel(ctx, channel, options, started); return outcome; }
    catch (error) { outcome = { ok: false, error: error.message, trace: error.trace }; throw error; }
    finally { noteStop(ctx, channel, started, outcome); }
  },

  async _stopChannel(ctx, channel, { timeoutMs = STOP_TIMEOUT_MS } = {}, started = Date.now()) {
    const handle = ctx?.handle;
    const root = pidOf(handle);
    const left = () => Math.max(1500, timeoutMs - (Date.now() - started));
    const trace = [{ t: Date.now() - started, step: 'stop-requested', root }];
    // Hub 里由 core 统一停（修订 5 B3）：停前按 PID 记子进程树快照、正常退出最多等一半时限、之后按树结束，
    // 孤儿（Bash、MCP）在后台按快照核出生时间结束。适配器不再自己列进程表（忙机上 2–5 秒）。
    if (typeof ctx?.stopCurrent === 'function') {
      await ctx.stopCurrent({ timeoutMs: left() });
      trace.push({ t: Date.now() - started, step: 'core-stopped' });
      return { ok: true, sourceConfirmedStopped: true, survivors: [], members: [], elapsedMs: Date.now() - started, trace };
    }
    // HUB-H 一律由宿主停（独占进程、核实退出）；没有宿主能力时如实失败，交控制器回滚，不自己按进程树盲杀。
    void channel; void root; void GRACEFUL_STOP_MS; void within;
    throw Object.assign(new Error('宿主没有提供停止能力（ctx.stopCurrent）'), { code: 'CLAUDE_STOP_UNSUPPORTED', trace });
  },

  // 已知遮挡：旁路权限确认框（账号没设 skipDangerousModePermissionPrompt 时出现，默认高亮「No, exit」）。
  // 一次只按一个键：光标在「No, exit」上就下移，在「Yes, I accept」上就回车。
  // 信任框不在这里按：Hub 启动终端前已预写信任记录，残留时由 session-manager 按行定位确认，避免两边同时按键。
  // 首次引导页：按「最后出现的是谁」判。返回控制器合同 {keys, id, maxRetries, delayMs}（修订 6 K3，按 id 封顶次数），
  // 或 {fail, code}——没有能安全代按的键，ready 据此立即判失败。
  prelude(screenText) {
    const screen = String(screenText || '');
    if (ptyScreenReady(screen)) return null;
    const footer = lastIndex(screen, READY_FOOTER_RE);
    const theme = lastIndex(screen, ONBOARDING_THEME_RE);
    const goOn = lastIndex(screen, ONBOARDING_CONTINUE_RE);
    const login = lastIndex(screen, ONBOARDING_LOGIN_RE);
    const latest = Math.max(theme, goOn, login);
    if (latest >= 0 && latest > footer) {
      if (latest === login) return { fail: ONBOARDING_FAIL, code: 'CLAUDE_ONBOARDING_REQUIRED' };
      // 同一页只按一次回车：画面还没刷新时不重复按，免得把下一页也按掉
      if (latest === theme) return { keys: '\r', id: 'claude-onboarding-theme', maxRetries: 1, delayMs: 800 };
      return { keys: '\r', id: 'claude-onboarding-continue', maxRetries: 2, delayMs: 800 };
    }
    const autoAsk = lastIndex(screen, AUTO_MODE_ASK_RE);
    if (autoAsk >= 0 && autoAsk > footer) {
      let last = null;
      AUTO_MODE_CURSOR_RE.lastIndex = 0;
      for (let m = AUTO_MODE_CURSOR_RE.exec(screen); m; m = AUTO_MODE_CURSOR_RE.exec(screen)) last = /^No/i.test(m[1]) ? 'no' : 'yes';
      if (last === 'yes') return { keys: '\x1b[B', id: 'claude-auto-mode-down', maxRetries: 2, delayMs: 600 };
      if (last === 'no') return { keys: '\r', id: 'claude-auto-mode-keep', maxRetries: 2, delayMs: 600 };
      return null;
    }
    if (!/Bypass Permissions mode/i.test(screen) || !/Yes, I accept/i.test(screen)) return null;
    const cursor = /❯\s*(?:\d\.\s*)?(No, exit|Yes, I accept)/g;
    let last = null;
    for (let m = cursor.exec(screen); m; m = cursor.exec(screen)) last = m[1];
    if (last === 'No, exit') return { keys: '\x1b[B', id: 'claude-bypass-down' };
    if (last === 'Yes, I accept') return { keys: '\r', id: 'claude-bypass-accept' };
    return null;
  },

  // 控制器托管按键时（ctx.preludeManaged，修订 6 K3）这里只判就绪与不可代按的阻断；否则自己按 prelude 的键，次数同样按 id 封顶。
  async ready(ctx, channel) {
    if (channel === 'structured') {
      const handle = ctx?.handle;
      if (!handle || typeof handle.start !== 'function') throw new Error('结构化通道还没建立');
      await within(handle.start(), STRUCTURED_READY_TIMEOUT_MS, () => {
        throw Object.assign(new Error('Claude 结构化通道连接超时'), { code: 'CLAUDE_READY_TIMEOUT' });
      });
      if (handle.runtime && handle.runtime.connection !== 'connected') {
        throw new Error('Claude 结构化通道未连上：' + (handle.runtime.reason || handle.runtime.connection));
      }
      return;
    }
    const deadline = Date.now() + PTY_READY_TIMEOUT_MS;
    let lastScreen = null, lastChangeAt = Date.now();
    const pressed = new Map();
    // 取消：控制器托管期间进来、托管结束（总时限到 / 回滚 / 完成）就停；终端句柄换了也停；或显式 ctx.signal
    const managedAtStart = !!ctx?.preludeManaged;
    const ptyAtStart = ctx?.pty || null;
    const cancelled = () => (managedAtStart && !ctx.preludeManaged) || !!ctx?.signal?.aborted
      || (ptyAtStart && ctx.pty && ctx.pty !== ptyAtStart);
    while (Date.now() < deadline) {
      if (cancelled()) throw Object.assign(new Error('Claude 终端就绪等待已取消'), { code: 'CLAUDE_READY_CANCELLED' });
      const screen = typeof ctx?.screenText === 'function' ? ctx.screenText() : '';
      if (ptyScreenReady(screen)) return;
      if (screen !== lastScreen) { lastScreen = screen; lastChangeAt = Date.now(); }
      else if (Date.now() - lastChangeAt >= PTY_READY_IDLE_MS) {
        throw Object.assign(new Error(`Claude 终端 ${Math.round(PTY_READY_IDLE_MS / 1000)} 秒没有任何输出`), { code: 'CLAUDE_READY_TIMEOUT' });
      }
      const action = this.prelude(screen);
      if (action && action.fail) throw Object.assign(new Error(action.fail), { code: action.code || 'CLAUDE_READY_BLOCKED' });
      if (action && action.keys && !ctx.preludeManaged && typeof ctx.writeRaw === 'function') {
        const used = pressed.get(action.id) || 0;
        if (used < (action.maxRetries ?? 3)) {
          pressed.set(action.id, used + 1);
          ctx.writeRaw(action.keys);
          await sleep(action.delayMs ?? 600);
          continue;
        }
      }
      await sleep(200);
    }
    throw Object.assign(new Error(`Claude 终端 ${Math.round(PTY_READY_TIMEOUT_MS / 1000)} 秒内没有就绪`), { code: 'CLAUDE_READY_TIMEOUT' });
  },

  historyFile(ctx) {
    const info = ctx?.info || {};
    const id = this.nativeId(info) || ctx?.nativeId;
    if (!id) return null;
    if (info.transcriptPath && path.basename(String(info.transcriptPath), '.jsonl') === id) return String(info.transcriptPath);
    const env = { ...(ctx?.env || process.env) };
    if (info.claudeConfigDir) env.CLAUDE_CONFIG_DIR = info.claudeConfigDir;
    try { return findNativeClaudeHistory(id, { cwd: ctx?.cwd || info.cwd, env }); }
    catch { return null; }
  },

  // 待发箱的游标（修订 1 第 2 条）：发出前记下会话记录当时的文件、字节长度、文件出生时间和时刻；
  // 之后只在游标之后找这句话。/clear 换到新文件时，新文件里的内容都算在游标之后。
  transcriptCursor(ctx) {
    const file = this.historyFile(ctx);
    let offset = 0;
    let birth = 0;
    try { if (file) { const stat = fs.statSync(file); offset = stat.size; birth = stat.birthtimeMs; } } catch {}
    return { type: 'claude-jsonl', sessionId: this.nativeId(ctx?.info) || ctx?.nativeId || null, file: file || null, offset, birth, at: Date.now() };
  },

  // 统一合同：{userTexts, messages:[{id,text,ts,clientSubmissionId,sourceIndex}], complete, danglingTool}
  // 给了 cursor：messages 只含游标之后、且不早于游标时刻的用户原话；历史对不上时 complete=false。
  // 没给 cursor：最近若干条（交接前读尾部用）。danglingTool 始终按文件尾部最后一段回答判断。
  // clientSubmissionId：结构化提交写进 jsonl 的 uuid 就是 Hub 记的 userMessageId，能对上就带出提交号（一对一确认用）。
  async transcriptTail(ctx, options = {}) {
    // 控制器当前写法传 {since}，统一合同写 {cursor}：两种都认
    if (!options.cursor && options.since) options = { ...options, cursor: options.since };
    const file = this.historyFile(ctx);
    const tail = readClaudeTranscriptTail(file, options);
    const submissions = new Map();
    const records = ctx?.structured?.records || ctx?.handle?.records;
    if (records && typeof records.values === 'function') {
      for (const record of records.values()) if (record?.userMessageId) submissions.set(record.userMessageId, record.submissionId || null);
    }
    const toMessage = (entry, index, sourceIndex) => ({ id: entry.uuid || `${path.basename(String(file || ''), '.jsonl')}:${sourceIndex ?? index}`,
      text: entry.text, ts: entry.at || 0, clientSubmissionId: (entry.uuid && submissions.get(entry.uuid)) || null,
      sourceIndex: sourceIndex ?? index });
    let messages;
    let complete = true;
    if (options.cursor) {
      if (options.cursor.sessionId && this.nativeId(ctx?.info) && options.cursor.sessionId !== this.nativeId(ctx?.info)
          && !(options.cursor.file && file && path.dirname(options.cursor.file) === path.dirname(file))) {
        // 游标属于别的会话（且不是同目录下 /clear 换出来的新文件）：对不上，交给人判断
        return { userTexts: [], messages: [], userEntries: null, complete: false,
          danglingTool: danglingOf(tail) };
      }
      const after = readAfterCursor(file, options.cursor);
      complete = after.complete;
      const since = Number(options.cursor.at) || 0;
      messages = [];
      for (const { row, offset } of after.rows) {
        const text = humanText(row);
        if (text === null) continue;
        const entry = { text, uuid: row.uuid || null, at: Date.parse(row.timestamp || '') || 0 };
        // 记录里的时间来自 CLI 本机时钟，与 Hub 同一台电脑；留 1 秒余量
        if (since && entry.at && entry.at < since - 1000) continue;
        messages.push(toMessage(entry, messages.length, offset));
      }
    } else {
      messages = (tail.userEntries || []).map((entry, index) => toMessage(entry, index));
      complete = !!file;
    }
    // userEntries：控制器 Outbox.judge 读的形状；历史对不上时给 null，控制器据此判「可能没送到」交给人，不自动补发
    const userEntries = options.cursor && !complete ? null
      : messages.map(m => ({ id: m.id, text: m.text, at: m.ts, clientSubmissionId: m.clientSubmissionId }));
    return { userTexts: messages.map(m => m.text), messages, userEntries, complete,
      danglingTool: danglingOf(tail) };
  },

  unsupportedInStructured(text, _ctx, { source, literal = false } = {}) {
    if (literal === true) return false; // 用户确认按原文发送
    // 「!命令」是终端的 bash 模式（在本机直接跑命令、结果进对话），/rewind 是终端的回退选择器：结构化协议都没有，
    // 转真实终端照原样输入（由「需要终端」路由打开终端代为输入）。
    // 只认用户亲手输入、且 ! 后紧跟 ASCII 命令字符的：「!注意这个 bug」这类中文普通话照常发给模型。
    if (bangCommand(text, source)) return true;
    const match = /^\s*\/([A-Za-z][\w-]*)/.exec(String(text || ''));
    return !!match && (PTY_ONLY_COMMANDS.has(match[1].toLowerCase()) || TERMINAL_PICKERS.has(match[1].toLowerCase()));
  },

  // 引擎对斜杠命令的回执表明它只能在终端里做（清单之外、新版本新增的同类命令）
  unsupportedResult(resultText) { return UNAVAILABLE_RE.test(String(resultText || '')); },
};

module.exports = adapter;
module.exports.ptyScreenReady = ptyScreenReady;
module.exports.PTY_ONLY_COMMANDS = PTY_ONLY_COMMANDS;
module.exports.bangCommand = bangCommand;
