'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { JsonlTail } = require('./jsonl-tail');
const { captureClaudeMessage, claudeTranscriptTurns } = require('./claude-native-transcript');
const paste = require('./pty-prompt-submit');
const { dshTurnStatus, dshFailureText } = require('./dsh-turn-outcome');
const logCompact = require('./dsh-event-log-compact');
const textOf = content => (content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n');
// 回执比对：DSH 记下的用户消息偶尔多出终端残留的几个字符前缀（本机真实记录 52 条里 1 条以 ';1_' 开头），
// 或首尾空白被输入框收掉。只放宽这两种情况：前缀限 1～8 个 ASCII 可见字符（「同意」不会被认成「不同意」），正文本身必须一致。
function sameSubmittedText(sent, seen) {
  if (typeof sent !== 'string' || typeof seen !== 'string') return false;
  if (sent === seen) return true;
  const a = sent.trim(), b = seen.trim();
  if (!a || !b) return false;
  return a === b || (b.length > a.length && b.endsWith(a) && /^[!-~]{1,8}$/.test(b.slice(0, b.length - a.length)));
}
// The native question panel keeps stdin until the terminal answers it. The Hub
// cannot answer for the user, so it publishes the question verbatim: the status
// line names it and the "到终端处理" panel points at the right terminal.
// Options stay inline on one line on purpose — numbered lines would be parsed as
// quick-reply chips, and those fill the composer (blocked while waiting).
function describeQuestion(raw) {
  let input; try { input = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return ''; }
  const list = Array.isArray(input?.questions) ? input.questions : (input?.question ? [input] : []);
  return list.map(question => {
    const text = String(question?.question || '').trim();
    const options = (question?.options || []).map(option => String(option?.label || '').trim()).filter(Boolean);
    if (!text && !options.length) return '';
    return options.length ? `${text}（${options.join(' / ')}）` : text;
  }).filter(Boolean).join(' / ').slice(0, 400);
}
class DshCliSession extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.isCliProvider = true; this.closed = false;
    this.runtime = { connection: 'starting', state: 'starting', epoch: 1, turnId: null };
    this.records = []; this.contentRevision = 0; this.threadId = null;
    // 就绪后核对接回的是原会话。默认 false，旧的卡片接力与普通 DSH 终端不变。
    this.managed = options.managedByChannel === true;
    // 群聊成员的 DSH 终端（负责人 #843，真机 S31：Hub 重启后刚拉起就贴首句被开场动画吞掉、撞写锁干等 150 秒）：
    // 同样做首句保护（画面静止）、撞写锁快败（含接回原会话时 ready 后不 bound）；启动失败时 send() 按「没发出」退回（cli-not-ready）。
    // 其余（启动失败不刷 action-error、接回会话核对）仍只属于结构化交接。
    this.groupTerminal = !this.managed && options.groupTerminal === true;
    this.launchGuarded = this.managed || this.groupTerminal;
    // Interjections are acknowledged at the composer, so their submission id is
    // claimed when the native user/message finally lands (one entry per send).
    this.pendingSteers = [];
    // Native usage is per request: inputTokens is the whole prompt that request
    // carried, so the sum is the real consumption while the last one is the
    // live context occupancy. request/context owns the window size.
    this.usageTotals = { input: 0, output: 0, cached: 0, total: 0 };
    this.contextWindow = null; this.contextUsed = null;
    // Background jobs run outside the turn's visible tool row; their lifecycle
    // is the only signal that a "long silence" is work in progress.
    this.jobs = new Map();
    this.log = path.join(options.home, '.dsh', 'hub-events', randomUUID() + '.jsonl');
    // 「问一下」：问题文件放这里，DSH 里的 Hub 观察插件作答后把回答写回事件日志（type: 'btw'）。
    this.askDir = this.log.replace(/\.jsonl$/, '-asks'); this.sideAsks = new Map();
    fs.mkdirSync(path.dirname(this.log), { recursive: true }); fs.writeFileSync(this.log, '');
    logCompact.markActive(this.log);
  }
  get pid() { return this.pty?.pid || null; }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  // 会话管理器用同一标记识别卡片和终端的交接退出，保留原会话供控制器回退。
  get managedByChannel() { return this.managed; }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize(cols, rows) { this.cols = cols; this.rows = rows; this.pty?.resize(cols, rows); }
  write(data) { if (this.closed) throw new Error('DSH CLI 已退出'); this.pty?.write(data); }
  apply(patch) { this.runtime = { ...this.runtime, ...patch }; this.emit('state', this.runtime); }
  lifecycle(type, extra = {}) { this.emit('lifecycle', { type, hubSessionId: this.options.id,
    kind: this.options.kind, threadId: this.threadId, turnId: this.runtime.turnId, signalSource: 'provider-cli', ...extra }); }
  start() { return this.ready ||= this.launch(); }
  // 终端尾巴写日志前：去控制符，并把启动环境里的 Key/Token 值与常见密钥形态打码（终端里可能回显配置值，复审补点）
  safeTail(n) {
    let t = String(this.output || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\s+/g, ' ').trim().slice(-n);
    const env = (this.options && this.options.launch && this.options.launch.env) || {};
    for (const [k, v] of Object.entries(env)) if (/KEY|TOKEN|SECRET|PASSWORD/i.test(k) && v && String(v).length >= 6) t = t.split(String(v)).join('***');
    try { t = require('./hub-feedback').redact(t); } catch { /* 打码工具不可用时至少已去掉启动环境里的值 */ }
    return t.replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-***');
  }
  async launch() {
    if (this.closed) throw new Error('DSH CLI 已关闭');
    this.tail = new JsonlTail(this.log, row => { try { this.observe(row); } catch (error) { this.fail(error); } });
    try { await this.tail.start(); }
    catch (error) { this.endBeforeSpawn(error, 1); throw error; }
    if (this.closed) throw new Error('DSH CLI 已关闭');
    // 日志准备时即可关闭。仅在即将启动进程时建立就绪承诺，避免此间关闭产生未处理的拒绝。
    const ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    // 同一 home 下以前几次启动留下的事件日志：后台把逐字流式帧删掉（core/dsh-event-log-compact.js），不挡启动。
    const sweep = setTimeout(() => { logCompact.sweepEventLogs(path.dirname(this.log), { skip: this.log }).catch(() => {}); }, 30000);
    sweep.unref?.();
    // DSH 冷启动要装载上百个插件：11-20 隔离实测空机 26–34 秒，整机 CPU 满载时超过 60 秒，原来的 60 秒会把正常启动判成失败。
    this.spawnTerminal();
    return ready;
  }
  // 拉起一次 DSH 终端进程。原会话读不出来、换新会话时（replaceMissingResume）会再调一次；
  // 旧进程的输出、退出和延时报错都按「是不是当前这个进程」过滤，不影响新进程。
  spawnTerminal() {
    const gen = this.spawnGen = (this.spawnGen || 0) + 1;
    const startMs = Number(process.env.AI_HUB_DSH_START_TIMEOUT_MS) > 0 ? Number(process.env.AI_HUB_DSH_START_TIMEOUT_MS) : 150000;
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      const tail = this.safeTail(300);
      console.warn(`[dsh-cli] start not confirmed in ${startMs}ms (pid ${this.pty?.pid}, ${String(this.output || '').length} bytes out); terminal tail: ${tail}`);
      this.fail(new Error(`DSH 启动 ${Math.round(startMs / 1000)} 秒还没就绪：电脑很忙时首次启动会更慢，可点「后台」看终端里停在哪一步；关掉会话重开一次，仍不行请「一键反馈」。`));
    }, startMs);
    try {
      const pty = this.pty = require('./pty-host').spawnPty(require('node-pty'), this.options.launch.command, this.options.launch.args, {
        cwd: this.options.cwd, env: { ...this.options.launch.env, AI_HUB_DSH_EVENT_LOG: this.log, AI_HUB_DSH_ASK_DIR: this.askDir },
        cols: this.cols || 120, rows: this.rows || 35, name: 'xterm-256color', useConpty: true, conptyInheritCursor: false });
      require('./pty-process-owner').recordPtySpawn(pty);
      pty.onData(data => {
        if (pty !== this.pty) return;
        this.output = ((this.output || '') + data).slice(-32768); this.lastDataAt = Date.now(); this.emit('data', data);
        // 输入框一画出来就记住（负责人 #924）：bound 晚到时，等 waitForComposer 开始轮询，开场动画可能早把它挤出 32 KB 窗口了。
        // 在拼接后的末尾 8 KB 里判，跨块到达的也认得出；waitForComposer 里的判断留作后备。
        if (!this.readyDone && !this.composerPainted && /Say something|说点什么|❯/.test(this.output.slice(-8192).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))) this.composerPainted = true;
        if (this.launchGuarded && !this.readyDone && !this.closed && !this.launchFailed && dshLockBusyText(this.output)) { this.fail(this.launchFailure(null)); return; }
        // 群聊 DSH 终端接回原会话时，DSH 明说这个会话读不出来（不是写锁）：换新会话起来，这条照常送达（负责人 #904 F2）。
        if (this.canReplaceMissingResume() && dshResumeMissingText(this.output)) { this.replaceMissingResume(); return; }
        // DSH 明确报「startup failed」后不会自己退出：一看到就立即失败，不干等启动超时（复审补点）
        if (!this.readyDone && !this.startFailedSeen && /startup failed/i.test(this.output)) {
          this.startFailedSeen = true; clearTimeout(this.startTimer);
          console.warn(`[dsh-cli] startup failed (pid ${this.pty?.pid}); terminal tail: ${this.safeTail(300)}`);
          // 等 1.5 秒把后面的「Failed plugins …」也收进来，fail() 会据此写出是哪个插件、哪条校验
          setTimeout(() => { if (gen === this.spawnGen && !this.readyDone) this.fail(new Error('DSH 启动失败：终端里报了 startup failed，可点「后台」看具体原因；仍不行请「一键反馈」。')); }, 1500);
        }
      });
      pty.onExit(info => {
        if (pty !== this.pty) { this.emit('replaced-exit', info); return; }
        if (!this.readyDone) console.warn(`[dsh-cli] exited before ready: ${JSON.stringify(info)}; terminal tail: ${this.safeTail(600)}`);
        this.closed = true; this.exitInfo = info; this.fail(this.launchGuarded && !this.readyDone ? this.launchFailure(info) : new Error('DSH CLI 已退出')); this.dispose(); this.emit('exit', info);
      });
      if (this.launchGuarded) this.startWatchdog();
    } catch (error) {
      if (!this.pty) this.endBeforeSpawn(error, 1);
      else { this.fail(error); this.dispose(); }
    }
  }
  canReplaceMissingResume() {
    return this.groupTerminal && !!this.options.resumeId && !this.readyDone && !this.closed && !this.launchFailed
      && !this.resumeReplaced && !dshLockBusyText(this.output);
  }
  // 原会话读不出来：结束这次进程，去掉启动参数里的接回会话号，用新会话再起一次；新会话 bound 后 session-manager 写回 acpSid。
  // 写锁（原进程还活着）绝不走这里：换新会话会分叉成两个会话。
  replaceMissingResume() {
    const previous = this.options.resumeId;
    const old = this.pty;
    console.warn(`[dsh-cli] resume ${previous} not readable; starting a fresh session (pid ${old?.pid}); terminal tail: ${this.safeTail(300)}`);
    try {
      const launch = this.options.launch;
      const env = { ...launch.env }; delete env.DSH_TUI_RESUME_SESSION;
      const at = launch.args.indexOf('--patch');
      if (at >= 0 && launch.args[at + 1]) {
        const file = launch.args[at + 1];
        const patches = JSON.parse(fs.readFileSync(file, 'utf8'));
        for (const p of Array.isArray(patches) ? patches : []) if (p && p.id === 'dsh-tui' && p.config) delete p.config.sessionId;
        fs.writeFileSync(file, JSON.stringify(patches, null, 2));
      }
      this.options = { ...this.options, resumeId: null, launch: { ...launch, env } };
    } catch (error) { this.fail(Object.assign(new Error(`DSH 原会话读不出来，换新会话也没起来：${error.message}`), { code: 'DSH_RESUME_MISSING' })); return; }
    this.resumeReplaced = { previousSessionId: previous, at: Date.now(), announced: false };
    this.output = ''; this.bootReady = false; this.bootReadyAt = 0; this.startFailedSeen = false; this.quietWaitSince = 0; this.lastDataAt = 0; this.composerPainted = false;
    this.pty = null;
    try { old?.kill(); } catch { /* 旧进程已退出 */ }
    // 新进程用一份新的事件日志（m15 #907 P1-1）：观察插件写的 ready / bound 不带 pid，旧进程迟到写进旧日志的帧不能翻回新进程的状态。
    try { this.tail?.close(); } catch { /* 已关 */ }
    try { logCompact.markInactive(this.log); } catch { /* 只影响压缩 */ }
    this.log = path.join(path.dirname(this.log), randomUUID() + '.jsonl');
    fs.writeFileSync(this.log, ''); logCompact.markActive(this.log);
    this.tail = new JsonlTail(this.log, row => { try { this.observe(row); } catch (error) { this.fail(error); } });
    this.emit('resume-replaced', { previousSessionId: previous });
    this.tail.start().then(() => { if (!this.closed && !this.readyDone) this.spawnTerminal(); },
      error => this.fail(Object.assign(new Error(`DSH 原会话读不出来，换新会话也没起来：${error.message}`), { code: 'DSH_RESUME_MISSING' })));
  }
  // 结构化交接专用的启动看门狗：60 秒没有任何进展（终端输出或事件日志）判失败，不干等满 150 秒；
  // 事件日志报了 ready 却迟迟不 bound，多半是原会话的写入锁还被占着，按 DSH_LOCK_BUSY 快速返回。
  startWatchdog() {
    const launchedAt = this.launchedAt = Date.now();
    const stallMs = Number(this.options.launchStallMs) > 0 ? Number(this.options.launchStallMs) : 60000;
    const boundMs = Number(this.options.boundAfterReadyMs) > 0 ? Number(this.options.boundAfterReadyMs) : 15000;
    clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (this.readyDone || this.closed || this.launchFailed) { clearInterval(this.watchdog); return; }
      const now = Date.now();
      const stage = this.threadId ? 'bound' : this.bootReady ? 'booted' : this.lastDataAt ? 'painting' : 'starting';
      this.emit('launch-progress', { elapsedMs: now - launchedAt, stage });
      // ready 后迟迟不 bound 只在接回原会话（resume）时才是撞锁征兆；群聊里的全新会话不按它判。
      if (this.bootReady && !this.threadId && (this.managed || this.options.resumeId) && now - this.bootReadyAt > boundMs) { this.fail(this.launchFailure(null, { boundTimeout: true })); return; }
      const last = Math.max(launchedAt, this.lastDataAt || 0, this.lastEventAt || 0);
      // 无进展判失败只用于结构化交接；群聊终端冷启动在整机满载时可能长时间不出字，仍按 150 秒启动时限，不误杀正常冷启动。
      if (this.managed && now - last > stallMs) this.fail(Object.assign(new Error(`DSH 终端 ${Math.round(stallMs / 1000)} 秒没有任何进展`), { code: 'DSH_START_STALLED' }));
    }, Number(this.options.watchdogTickMs) > 0 ? Number(this.options.watchdogTickMs) : 500);
    this.watchdog.unref?.();
  }
  // 启动失败归类：撞写锁（屏幕字样，或 ready 后不 bound）→ DSH_LOCK_BUSY；未就绪就退出 → DSH_EXITED（带退出码）。
  launchFailure(exit, { boundTimeout = false } = {}) {
    const lockText = dshLockBusyText(this.output);
    const exitCode = exit && Number.isFinite(exit.exitCode) ? exit.exitCode : null;
    if (lockText || boundTimeout) {
      return Object.assign(new Error('DSH 会话的写入锁还被占着，终端没能接回原会话'),
        { code: 'DSH_LOCK_BUSY', lockText: lockText || '', suspected: !lockText, exitCode });
    }
    return Object.assign(new Error(`DSH 终端启动前就退出了${exitCode === null ? '' : `（退出码 ${exitCode}）`}`), { code: 'DSH_EXITED', exitCode });
  }
  // 结束终端并确认进程已退出（重试前必须先做，防止上一只终端迟到拿锁）。不刷 action-error。
  async killAndWait(timeoutMs = 5000) {
    this.quietClose = true;
    const pid = this.pty?.pid || null;
    const exited = this.exitInfo || !this.pty ? Promise.resolve() : new Promise(resolve => this.once('exit', resolve));
    this.kill();
    if (!this.pty) return { exited: true, pid };
    const deadline = Date.now() + timeoutMs;
    let timer;
    const timedOut = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); });
    await Promise.race([exited, timedOut]);
    clearTimeout(timer);
    while (pid && pidAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    return { exited: !(pid && pidAlive(pid)), pid };
  }
  // 不经 TUI 输入框，主会话正在跑也能问；同一会话的问题由调用方按顺序发。
  askSide(question, { timeoutMs = 180000, signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed || this.runtime.connection !== 'connected') return Promise.reject(new Error('DSH 终端未连接，请先恢复会话'));
    if (!this.threadId) return Promise.reject(new Error('DSH 还没有会话记录，请等首轮开始后再问'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const file = path.join(this.askDir, id + '.ask.json');
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); this.sideAsks.delete(id); };
      const stop = error => {
        // 只取消这条 HTTP 旁问；主 DSH 终端继续运行。
        try { fs.unlinkSync(file); } catch { /* 观察插件可能已经取走 */ }
        try { fs.writeFileSync(path.join(this.askDir, id + '.cancel.json'), '{}', 'utf8'); } catch { /* 终端已退出 */ }
        cleanup(); reject(error);
      };
      const onAbort = () => stop(signal.reason);
      const timer = setTimeout(() => stop(new Error(`DSH 超过 ${Math.round(timeoutMs / 1000)} 秒没答完`)), timeoutMs + 5000);
      this.sideAsks.set(id, { resolve: value => { cleanup(); resolve(value); }, reject: error => { cleanup(); reject(error); }, timer });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        fs.mkdirSync(this.askDir, { recursive: true });
        fs.writeFileSync(file + '.tmp', JSON.stringify({ id, question: String(question), timeoutMs }), 'utf8');
        fs.renameSync(file + '.tmp', file);
      } catch (error) { cleanup(); reject(error); }
    });
  }
  settleSideAsk(row) {
    const waiter = this.sideAsks.get(row.id);
    if (!waiter) return;
    clearTimeout(waiter.timer); this.sideAsks.delete(row.id);
    if (row.answer) waiter.resolve({ answer: String(row.answer) });
    else waiter.reject(new Error(row.error || 'DSH 没有给出回答'));
  }
  fail(error) {
    // 结构化交接的终端：启动失败只按第一次归类为准（撞锁之后的「startup failed」延时报错和退出不再覆盖原因）。
    if (this.launchGuarded && this.launchFailed && !this.readyDone) return;
    // Boot failures occur before the event observer exists; retain the actionable package cause.
    const classified = this.launchGuarded && error && error.code;
    if (classified && !this.readyDone) this.launchFailed = true;
    if (!classified && /(?:Cannot find|ERR_MODULE_NOT_FOUND|missing)[^\r\n]{0,180}(?:dsh-user-questions|dsh-llm-pi-ai)/i.test(this.output || '')) {
      // 讲清缺的是哪几个同代插件、从哪个目录启动的（2026-11-17）。
      const missing = [...new Set([...String(this.output).matchAll(/Cannot find (?:package|module) '(@deepseek-ai\/dsh-[\w.-]+)'/g)].map(m => m[1]))];
      const where = /imported from (.+?)[\\/]node_modules[\\/]@deepseek/.exec(String(this.output))?.[1];
      error = new Error(`DSH CLI 终端运行环境不完整${missing.length ? `：缺同代插件 ${missing.slice(0, 4).join('、')}` : ''}${where ? `（启动目录 ${where.trim()}）` : ''}。` + require('./dsh-cli-profile').DSH_REPAIR_HINT);
    } else if (!classified && /startup failed/i.test(this.output || '')) {
      // DSH 自己报「startup failed」（插件配置校验不过等）：以前只显示「启动未确认，请查看终端」，用户看不到原因（2026-11-20）。
      // 只取插件名和第一行校验信息，不带原始诊断（DSH 提示原始诊断里可能有配置值）。
      const plain = String(this.output).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
      const m = /Failed plugins[^\n]*\n\s*([\w@./-]+)\s*\n(?:\s*Package:\s*([\w@./-]+)\s*\n)?\s*([^\n]{0,160})(?:\n\s*(-[^\n]{0,160}))?/.exec(plain);
      const line = /startup failed:\s*([^\r\n]{0,220})/i.exec(plain)?.[1]?.trim();
      const detail = m ? `插件 ${m[1]}${m[2] ? `（${m[2]}）` : ''}：${[m[3], m[4]].filter(Boolean).map(s => s.trim()).join(' ')}`
        : line && !/^dsh: startup failed/i.test(line) ? line.replace(/\s*\(provider=[^)]*\)/, '') : '';
      error = new Error(`DSH 启动失败${detail ? `——${detail}` : ''}。多半是 DSH 版本和这版 Hub 不配套：请先升级 Hub 到最新版；仍不行点「一键修复 DSH」，或「一键反馈」把这句发给维护人。`);
    }
    // 未就绪阶段的失败只认第一次（m15 #907 P0-1）：没有错误代码的（输入框没画出来、启动超时、startup failed）也一样，
    // 之后 F1 收进程触发的「已关闭」和进程退出不再覆盖原因、不再多刷报错。
    if (this.launchGuarded && !this.readyDone) this.launchFailed = true;
    for (const [id, waiter] of this.sideAsks) { clearTimeout(waiter.timer); waiter.reject(new Error('DSH 终端已断开：' + error.message)); this.sideAsks.delete(id); }
    clearTimeout(this.startTimer); this.readyReject?.(error);
    // 群聊 DSH 终端还没就绪就失败（输入框没画出来、启动超时、无进展等）：把这次的 DSH 进程收干净，
    // 不让它挂着占住会话，下次唤醒 / 重发是干净的一次启动（负责人 #904 F1，真机 S31D1）。
    if (this.groupTerminal && !this.readyDone && !this.closed && this.pty) setImmediate(() => { this.killAndWait().catch(() => {}); });
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.resolve({ ok: false, sendStatus: 'stuck', unconfirmed: true }); this.pending = null; }
    this.apply({ connection: 'disconnected', state: 'failed', reason: error.message });
    // 结构化交接拉起的终端：启动阶段的失败由控制器回滚并写状态行，Hub 自己结束终端也不算错，都不刷 action-error。
    // 群聊终端（groupTerminal）由 Hub 自己收掉进程（quietClose）时同样不刷。
    if (!((this.managed && !this.readyDone) || (this.launchGuarded && this.quietClose))) this.emit('action-error', error.message);
  }
  observe(row) {
    this.lastEventAt = Date.now();
    if (row.type === 'btw') { this.settleSideAsk(row); return; }
    if (this.closed) return;
    if (row.type === 'ready') { this.bootReady = true; this.bootReadyAt ||= Date.now(); return; }
    if (row.type === 'bound') {
      if (!this.threadId && this.options.resumeId && row.sessionId !== this.options.resumeId) throw Object.assign(new Error('DSH 恢复身份不一致，消息未发送'), { code: 'DSH_SESSION_MISMATCH' });
      if (path.resolve(row.cwd || '') !== path.resolve(this.options.cwd)) throw new Error('DSH 工作目录不一致');
      this.threadId = row.sessionId; this.records = []; this.seen = new Set(); this.seenFloor = 0; this._trimmedRecords = false;
      this.routeChecked = false; this.lastOutcome = null; this.activeTurn = null;
      this.runtime = { ...this.runtime, turnId: null };
      if (this.pending) { clearTimeout(this.pending.timer); this.pending.resolve({ ok: false, sendStatus: 'stuck', unconfirmed: true }); this.pending = null; }
      this.pendingSteers = [];
      this.currentModel = row.model || this.options.model;
      this.currentEffort = row.effort;
      for (const event of row.events || []) this.event(event, true);
      this.emit('bound', { threadId: this.threadId, path: this.log, cwd: row.cwd, model: this.currentModel, configOptions: this.configOptions });
      this.waitForComposer(row.sessionId, row.status).catch(error => this.fail(error)); return;
    }
    if (row.sessionId !== this.threadId) return;
    if (row.type === 'event') this.event(row.event);
    else if (row.type === 'stream') this.stream(row.frame);
    else if (row.type === 'waiting') this.apply({ state: 'waiting' });
    else if (row.type === 'status' && row.status === 'running') this.apply({ state: 'running' });
    else if (row.type === 'error') this.emit('action-error', row.message);
  }
  stream(frame) {
    // Usage frames carry no attemptId and arrive once per request, so they are
    // accounted before the attempt lookup (which a usage frame would miss).
    if (frame.type === 'chunk' && frame.chunk?.type === 'usage') { this.accountUsage(frame.chunk.usage); return; }
    const record = this.records.at(-1); if (!record) return;
    if (frame.type === 'start') {
      record.streams ||= new Map();
      record.streams.set(frame.attemptId, { type: 'assistant', partial: true, uuid: frame.attemptId,
        message: { id: frame.attemptId, content: [] } });
    } else if (frame.type === 'end') record.streams?.delete(frame.attemptId);
    else {
      const message = record.streams?.get(frame.attemptId)?.message, chunk = frame.chunk;
      if (message && ['text-delta', 'reasoning-delta'].includes(chunk?.type)) {
        const index = chunk.index ?? 0, thinking = chunk.type === 'reasoning-delta';
        const block = message.content[index] ||= thinking ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' };
        block[thinking ? 'thinking' : 'text'] += chunk.text || '';
      }
    }
    this.contentRevision++; this.emit('items');
  }
  async waitForComposer(sessionId, nativeStatus) {
    // Native discovery is published only after the TUI renderer has mounted.
    // agent/created alone precedes stdin readiness and loses early PTY input.
    const file = path.join(this.options.home, '.dsh-tui/inject/servers.json');
    for (const end = Date.now() + 55000; Date.now() < end && !this.closed;) {
      let entries = []; try { entries = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      // 输入框画出来一次就记住（负责人 #912，真机 S31M/S31D1）：开场鲸鱼动画每 160 ms 整块重画，等画面静止的几秒里
      // 会把「说点什么 ❯」挤出 32 KB 的输出窗口，再按窗口判就永远判不到、干等 55 秒。换新会话重新拉起时清掉。
      if (!this.composerPainted && /Say something|说点什么|❯/.test((this.output || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))) this.composerPainted = true;
      const painted = this.composerPainted === true;
      if (this.bootReady && painted && Array.isArray(entries) && entries.some(e => e.pid === this.pid && e.sessionId === sessionId
        && path.resolve(e.cwd) === path.resolve(this.options.cwd)) && this.composerQuiet()) {
        if (sessionId !== this.threadId) return;
        if (this.managed && this.options.resumeId && this.threadId !== this.options.resumeId)
          throw Object.assign(new Error('DSH 终端接回的不是原会话'), { code: 'DSH_SESSION_MISMATCH' });
        this.apply({ connection: 'connected', state: nativeStatus === 'running' || this.records.at(-1)?.status === 'running' ? 'running' : 'idle', turnId: this.activeTurn }); clearTimeout(this.startTimer);
        this.prefWatcher?.close();
        this.prefWatcher = fs.watch(path.join(this.options.home, '.dsh-tui'), { persistent: false }, (_event, file) => {
          if (['model.json', 'effort.json'].includes(String(file))) this.observePreferences(String(file));
        });
        this.readyDone = true; this.readyResolve?.(); return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (!this.closed) throw new Error('DSH 输入界面尚未就绪，消息未发送');
  }
  // 去重用的事件序号表只增不减（每个流式事件一条）：超过 SEEN_KEEP 条时，数字序号只留最近一半，
  // 更老的用「低水位」判定为已见过（序号在同一会话里递增，重放从头开始，低于水位的必然处理过）。
  trimSeen() {
    const SEEN_KEEP = 20000;
    if (this.seen.size <= SEEN_KEEP) return;
    const nums = [...this.seen].filter(n => typeof n === 'number').sort((a, b) => a - b);
    if (nums.length < SEEN_KEEP / 2) return;
    const floor = nums[nums.length - Math.floor(SEEN_KEEP / 2)];
    for (const n of nums) { if (n >= floor) break; this.seen.delete(n); }
    this.seenFloor = Math.max(this.seenFloor || 0, floor);
  }
  event(event, replay = false) {
    if (this.seen.has(event.seq) || (typeof event.seq === 'number' && event.seq < (this.seenFloor || 0))) return;
    this.seen.add(event.seq);
    this.trimSeen();
    const d = event.data || {}, at = Number(event.time) || Date.parse(event.time) || Date.now();
    if (event.type === 'turn/start') {
      this.activeTurn = String(d.turn);
      if (!replay) { this.apply({ state: 'running', turnId: this.activeTurn }); this.lifecycle('turn-started', { startedAt: at }); }
    }
    if (event.type === 'user/message' && d.source?.kind === 'user') {
      const text = textOf(d.content), pending = !replay && sameSubmittedText(this.pending?.text, text) ? this.pending : null;
      const steered = replay ? null : this.takePendingSteer(text);
      // A message that lands while this very turn already has an open record is
      // an interjection, not the turn's opening prompt.
      const steer = !!steered || (!replay && this.runtime.state === 'running'
        && this.records.some(r => r.turnId === this.activeTurn && r.status === 'running'));
      this.records.push({ userMessageId: d.id || String(event.seq), turnId: this.activeTurn,
        text, createdAt: at, accepted: true, status: 'running',
        submissionId: pending?.id || steered?.id, ...(steer ? { steer: true } : {}) });
      if (!replay && !this._noTrim && require('./native-history-cap').trimRecords(this.records)) this._trimmedRecords = true;   // 内存只留最近若干轮，回放与全量历史不裁
      if (!replay) {
        this.lifecycle('prompt-submitted', { text, submittedAt: at, clientSubmissionId: pending?.id || steered?.id });
        if (pending) { clearTimeout(pending.timer); this.pending = null;
          pending.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'provider-cli',
            threadId: this.threadId, turnId: this.runtime.turnId, acknowledgementTurnId: this.runtime.turnId, clientSubmissionId: pending.id }); }
      }
    }
    const record = this.records.at(-1);
    const header = d.header?.config || d.header;
    if (event.type === 'request/header' && header?.model) {
      this.currentModel = header.model;
      // 这一轮实际请求的模型：卡片上的发言人写它（和 Claude / Codex 卡片一样写模型名，不写 deepseek-acp）。
      if (record) record.model = header.model;
      this.currentEffort = header.reasoningEffort;
      if (!replay) this.emit('bound', { threadId: this.threadId, model: this.currentModel,
        reasoningEffort: header.reasoningEffort, configOptions: this.configOptions });
    }
    // 非完全放开档（core/permission-modes.js dshPermission）：越界操作要用户在终端里点「允许一次 / 拒绝」
    // （dsh-user-approval 的 approval/asked → approval/decided）。等的时候侧栏显示「等待输入」，免得看起来像一直在跑。
    if (!replay && event.type === 'approval/asked') this.apply({ state: 'waiting', reason: 'DSH 请你确认一次越界操作：点「后台」进终端选「允许一次」或「拒绝」' });
    if (!replay && event.type === 'approval/decided' && this.runtime.state === 'waiting') this.apply({ state: 'running', reason: null });
    if (event.type === 'request/context' && Number(d.contextWindow) > 0) {
      const window = Number(d.contextWindow);
      if (window !== this.contextWindow) { this.contextWindow = window; this.emitUsage(); }
    }
    if (record && event.type === 'assistant/message') {
      record.streams?.clear();
      record.finalText = textOf(d.message?.content);
      captureClaudeMessage(record, { type: 'assistant', uuid: String(event.seq), timestamp: new Date(at).toISOString(),
        message: { id: String(event.seq), usage: { input_tokens: d.usage?.inputTokens, output_tokens: d.usage?.outputTokens }, content: (d.message?.content || []).map(b => b.type === 'reasoning'
          ? { type: 'thinking', thinking: b.text || '' } : b) } });
    } else if (record && event.type === 'tool/call') {
      if (!replay && d.name === 'ask_user_question') this.apply({ state: 'waiting', reason: describeQuestion(d.arguments) });
      let input; try { input = JSON.parse(d.arguments); } catch { input = d.arguments; }
      captureClaudeMessage(record, { type: 'assistant', uuid: 'tool-' + event.seq, timestamp: new Date(at).toISOString(),
        message: { id: 'tool-' + event.seq, content: [{ type: 'tool_use', id: d.callId, name: d.name, input }] } });
    } else if (record && event.type === 'tool/result') {
      if (!replay && this.runtime.state === 'waiting') this.apply({ state: 'running', reason: null });
      captureClaudeMessage(record, { type: 'user', uuid: 'result-' + event.seq, timestamp: new Date(at).toISOString(),
        message: { content: [{ type: 'tool_result', tool_use_id: d.message?.source?.callId,
          content: textOf(d.message?.content), is_error: d.isError === true }] } });
    } else if (event.type === 'turn/end') {
      const kind = d.reason?.kind;
      // 写到单步输出上限（max-tokens）算完成，不算失败；失败给一句人话（core/dsh-turn-outcome.js）。
      const status = dshTurnStatus(kind);
      const failure = status === 'failed' ? dshFailureText(d.reason?.error?.message, { kind }) : '';
      const turnId = String(d.turn);
      // A steered message opens another record inside the same native turn; the
      // turn's end settles every open record, not just the newest one.
      for (const item of this.records) if (item.turnId === turnId && item.status === 'running') {
        item.status = status; item.completedAt = at;
      }
      const turnRecord = record && (!record.turnId || record.turnId === turnId) ? record : null;
      if (turnRecord) { turnRecord.status = status; turnRecord.completedAt = at; }
      this.lastOutcome = { hubSessionId: this.options.id, threadId: this.threadId, turnId,
        status, completedAt: at, signalSource: 'provider-cli', finality: 'provider_final', text: turnRecord?.finalText || '',
        ...(failure ? { reason: failure, message: failure } : {}),
        ...(d.reason?.error?.message ? { rawReason: d.reason.error.message } : {}) };
      if (!replay) {
        const matchedPendingRecord = this.pending
          ? this.records.find(item => item.turnId === turnId
              && (item.submissionId === this.pending.id || sameSubmittedText(this.pending.text, item.text)))
          : null;
        if (this.pending && matchedPendingRecord) {
          const pending = this.pending; this.pending = null;
          clearTimeout(pending.timer);
          if (!matchedPendingRecord.submissionId) matchedPendingRecord.submissionId = pending.id;
          pending.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'provider-cli',
            threadId: this.threadId, turnId, acknowledgementTurnId: turnId, clientSubmissionId: pending.id });
        }
        const sub = this.runtime.submission;
        let subPatch = {};
        if (sub && ['submitting', 'unknown'].includes(sub.status)
            && (sub.turnId === turnId || Boolean(matchedPendingRecord)
              || (sub.id && this.records.some(item => item.turnId === turnId && item.submissionId === sub.id)))) {
          const { error: _ignored, ...restSub } = sub;
          subPatch = { submission: { ...restSub, status: 'accepted', turnId } };
        }
        this.apply({ state: status, turnId, completedAt: at,
          reason: status === 'failed' ? failure : null, ...subPatch });
        if (turnRecord) this.lifecycle(status === 'completed' ? 'turn-complete' : status === 'interrupted' ? 'turn-aborted' : 'turn-error', this.lastOutcome);
      }
    }

    if (event.type === 'job/registered' || event.type === 'job/settled') this.trackJob(event.type, d, at);
    this.contentRevision++; this.emit('items');
  }
  trackJob(type, data, at) {
    const id = String(data?.jobId || '');
    if (!id) return;
    const previous = this.jobs.get(id) || {};
    this.jobs.set(id, {
      id, kind: String(data?.kind || previous.kind || ''),
      label: String(data?.label || previous.label || ''),
      startedAt: Number(data?.startedAt) || previous.startedAt || at,
      status: type === 'job/registered' ? 'running' : String(data?.status || 'settled'),
      ...(type === 'job/settled' ? { finishedAt: Number(data?.finishedAt) || at, detail: String(data?.detail || '') } : {}),
    });
    // Settled jobs stay for the tooltip but must not grow the map forever.
    const settled = [...this.jobs.values()].filter(job => job.status !== 'running')
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0));
    for (const job of settled.slice(6)) this.jobs.delete(job.id);
    this.emitJobs();
  }
  emitJobs() {
    const running = [...this.jobs.values()].filter(job => job.status === 'running');
    const recent = [...this.jobs.values()].filter(job => job.status !== 'running')
      .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0)).slice(0, 3);
    this.emit('jobs', {
      running: running.map(job => ({ id: job.id, kind: job.kind, label: job.label, startedAt: job.startedAt })),
      recent: recent.map(job => ({ id: job.id, kind: job.kind, label: job.label, status: job.status, detail: job.detail || '' })),
    });
  }
  // DSH reports one usage frame per request: inputTokens counts only the fresh
  // prompt, cacheReadTokens the replayed prefix, and totalTokens the whole
  // request (prompt + reply) — that last one is what occupies the window now.
  accountUsage(usage) {
    const fresh = Number(usage?.inputTokens), output = Number(usage?.outputTokens);
    if (!Number.isFinite(fresh) || !Number.isFinite(output) || fresh < 0 || output < 0) return;
    const cached = Number(usage?.cacheReadTokens) > 0 ? Number(usage.cacheReadTokens) : 0;
    const input = fresh + cached;
    this.usageTotals.input += input; this.usageTotals.output += output; this.usageTotals.cached += cached;
    this.usageTotals.total = this.usageTotals.input + this.usageTotals.output;
    const windowed = Number(usage?.totalTokens);
    this.contextUsed = Number.isFinite(windowed) && windowed > 0 ? windowed : input + output;
    this.emitUsage();
  }
  emitUsage() {
    const totals = this.usageTotals;
    this.emit('usage', {
      at: Date.now(), model: this.currentModel || null,
      total: totals.total > 0 ? { inputTokens: totals.input, outputTokens: totals.output,
        totalTokens: totals.total, cachedInputTokens: totals.cached } : null,
      context: { used: this.contextUsed, window: this.contextWindow },
    });
  }
  // Match a native user/message back to the interjection that typed it, so the
  // record keeps the submission id the Hub's optimistic card was mounted with.
  takePendingSteer(text) {
    if (!Array.isArray(this.pendingSteers) || !this.pendingSteers.length) return null;
    const cutoff = Date.now() - 10 * 60_000;
    this.pendingSteers = this.pendingSteers.filter(entry => entry.at >= cutoff);
    const index = this.pendingSteers.findIndex(entry => sameSubmittedText(entry.text, text));
    return index < 0 ? null : this.pendingSteers.splice(index, 1)[0];
  }
  async send(text, options = {}) {
    try { await this.start(); }
    catch (error) { throw this.groupTerminal ? this.notStartedError(error) : error; }
    text = String(text).replace(/\r\n?/g, '\n');
    if (!options.configurationCommand && !this.routeChecked) {
      this.routeChecked = true;
      const models = this.routeModels();
      if (!models.some(m => m.id === this.currentModel)) {
        try { await this.configure({ model: this.options.model, effort: this.options.effort }); }
        catch (error) { this.routeChecked = false; throw Object.assign(error, { notSent: true }); }
      }
    }
    if (this.closed || this.runtime.connection !== 'connected') throw Object.assign(new Error('DSH CLI 未连接'), { notSent: true });
    if (this.configurePending && !options.configurationCommand) throw Object.assign(new Error('DSH 正在确认模型设置'), { notSent: true });
    if (options.attachments?.length) throw Object.assign(new Error('请在 DSH 终端中添加附件'), { notSent: true });
    const command = text.trimStart().startsWith('/');
    // A pending question owns stdin in the native TUI: pasting a prompt now
    // would be consumed as its answer, so the terminal keeps that decision.
    if (this.runtime.state === 'waiting') throw Object.assign(new Error('DSH 正在等你在后台终端回答提问，回答后可继续发送'), { notSent: true });
    if (this.pending) throw Object.assign(new Error('上一条消息还在等 DSH 确认，请稍候再发'), { notSent: true });
    // The native composer accepts input mid-turn: Enter steers the running turn
    // and the message is delivered at the next step boundary. The native
    // user/message event still proves what the session actually took; it can
    // land long after the keystroke, so a steer is acknowledged at the composer
    // instead of holding a receipt open for it.
    const steer = !command && this.runtime.state === 'running';
    const id = options.clientSubmissionId || randomUUID();
    if (steer) this.pendingSteers.push({ id, text, at: Date.now() });
    let receipt = null;
    if (!command && !steer) receipt = new Promise(resolve => { this.pending = { id, text, at: Date.now(), resolve,
      timer: setTimeout(() => { if (this.pending?.id === id) this.pending = null;
        resolve({ ok: false, sendStatus: 'stuck', unconfirmed: true }); }, 20000) }; });
    options.beforeStart?.();
    this.output = '';
    await paste.writeBracketedPaste({ writeToSession: (_id, chunk) => this.write(chunk) }, this.options.id, text);
    await paste.waitForPasteSettled({ settleMs: paste.computeSettleMs(text.length),
      echoNeedle: paste.echoNeedle(text), readOutputSince: () => this.output });
    this.write('\r');
    if (command) return { ok: true, sendStatus: 'dispatched', commandOutput: '已送入 DSH CLI，请在终端查看' };
    if (steer) return { ok: true, sendStatus: 'steered', steer: true, acknowledgementSource: 'native-composer',
      threadId: this.threadId, turnId: this.runtime.turnId, clientSubmissionId: id,
      message: '已插话，DSH 会在当前步骤结束后收到' };
    return receipt;
  }
  readTranscript(options = {}) {
    let source = this.records;
    if (this._trimmedRecords && this.log && !options.latestTurn && fs.existsSync(this.log)) {
      const needFull = options.turnId ? !this.records.some(r => r.turnId === options.turnId)
        : (!Number.isFinite(options.limit) || options.fromTail === false || options.limit > this.records.length);
      if (needFull) {
        try {
          const diskRecords = readDshCliRecords(this.log).records;
          const liveIds = new Set(this.records.map(r => r.userMessageId));
          source = [...diskRecords.filter(r => !liveIds.has(r.userMessageId)), ...this.records];
        } catch { /* 文件不可读时退回内存近期轮次 */ }
      }
    }
    let records = options.turnId ? source.filter(r => r.turnId === options.turnId) : source;
    if (options.latestTurn) records = records.slice(-1);
    const cards = claudeTranscriptTurns(records).map(card => {
      const record = records.find(r => r.userMessageId === (card.userMessageId || card.id));
      const identity = { providerTurnId: record?.turnId || null, clientSubmissionId: record?.submissionId || null };
      const model = card.role === 'assistant' ? record?.model || this.currentModel || this.options?.model || '' : '';
      return { ...card, ...identity, ...(record?.steer ? { steer: true } : {}), ...(model ? { model } : {}), kind: 'deepseek-acp', source: 'provider-cli',
        ...(card.displayMessages ? { displayMessages: card.displayMessages.map(m => ({ ...m, ...identity })) } : {}) };
    });
    return Number.isFinite(options.limit) ? options.fromTail === false ? cards.slice(0, options.limit) : cards.slice(-options.limit) : cards;
  }
  blocks() { return this.readTranscript({ latestTurn: true }).filter(c => c.role === 'assistant').slice(-1).map(c => ({ type: 'text', text: c.text || '' })); }
  finalText() { return this.blocks().map(b => b.text).join('\n'); }
  async readOutcome(turnId) { return this.lastOutcome?.turnId === turnId ? this.lastOutcome : null; }
  async reconcile() { if (this.runtime.connection !== 'connected') throw new Error('请先恢复 DSH CLI'); return this.runtime; }
  // Escape is the native interrupt (verified against the real TUI: the turn
  // aborts in ~0.2s), matching the other PTY agents' stop gesture.
  async interrupt() { if (['running', 'waiting'].includes(this.runtime.state)) this.write('\x1b'); }
  observePreferences(changed) {
    try {
      if (changed && changed !== 'model.json') throw new Error('unchanged');
      const pref = JSON.parse(fs.readFileSync(path.join(this.options.home, '.dsh-tui/model.json'), 'utf8'));
      if (pref.provider === this.routeProvider() && pref.model && pref.model !== this.currentModel) {
        this.currentModel = pref.model; this.emit('bound', { threadId: this.threadId, model: pref.model, configOptions: this.configOptions });
      }
    } catch {}
    try {
      if (changed && changed !== 'effort.json') throw new Error('unchanged');
      const pref = JSON.parse(fs.readFileSync(path.join(this.options.home, '.dsh-tui/effort.json'), 'utf8'));
      if (pref.effort && pref.effort !== this.currentEffort) {
        this.currentEffort = pref.effort; this.emit('bound', { threadId: this.threadId, reasoningEffort: pref.effort, configOptions: this.configOptions });
      }
    } catch {}
  }
  async configure({ model, effort } = {}, { timeoutMs = 15000 } = {}) {
    await this.start();
    if (this.configurePending || this.pending || ['running', 'waiting'].includes(this.runtime.state)) throw new Error('请等当前轮结束后再调整模型');
    const models = this.routeModels();
    const target = models.find(m => m.id === (model || this.currentModel || this.options.model));
    if (!target) throw new Error('该模型不在当前消费通道中');
    if (effort !== undefined && !Object.hasOwn(target.reasoningEfforts || {}, effort)) throw new Error('该模型不支持此思考强度');
    this.configurePending = true;
    try {
      for (const [key, value, command] of [['model', model, '/model ' + this.routeProvider() + '/'], ['effort', effort, '/effort ']]) {
        if (value === undefined || value === (key === 'model' ? this.currentModel : this.currentEffort)) continue;
        const file = path.join(this.options.home, '.dsh-tui', key + '.json');
        const revision = fs.existsSync(file) ? fs.statSync(file, { bigint: true }).mtimeNs : null;
        await this.send(command + value, { configurationCommand: true });
        let confirmed = false;
        for (const end = Date.now() + timeoutMs; Date.now() < end && !this.closed;) {
          try { confirmed = fs.statSync(file, { bigint: true }).mtimeNs !== revision && JSON.parse(fs.readFileSync(file, 'utf8'))[key] === value; } catch {}
          if (confirmed) break;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (!confirmed) throw new Error('DSH 未确认设置变更，请查看终端；Hub 未更新该设置');
        this.observePreferences();
      }
      return { modelId: this.currentModel || this.options.model, displayName: this.currentModel || this.options.model,
        effort: this.currentEffort, appliesOn: 'next-turn', confirmationSource: 'native-settings-write' };
    } finally { this.configurePending = false; }
  }
  // 模型路由由 Hub 写进启动补丁：套餐是 bailian-tpp，公司模型是 company-proxy（core/company-model-proxy.js）。
  routePatch() { return JSON.parse(fs.readFileSync(this.options.launch.args.at(-1), 'utf8')); }
  routeProvider(patch = this.routePatch()) { return patch.find(p => p.id === 'agent-default-model')?.config?.provider || 'bailian-tpp'; }
  routeModels() {
    const patch = this.routePatch();
    return patch.find(p => p.id === 'llm-pi-ai').config.providers[this.routeProvider(patch)].models;
  }
  get configOptions() {
    let choices = [];
    try { choices = Object.keys(this.routeModels().find(m => m.id === this.currentModel)?.reasoningEfforts || {}); }
    catch (error) { console.warn('[DSH CLI] model catalog unavailable:', error.message); }
    return choices.length ? [{ id: 'reasoning_effort', category: 'thought_level', type: 'select',
      currentValue: this.currentEffort || '', options: choices.map(value => ({ value, name: value })) }] : [];
  }
  async fork() {
    await this.start();
    if (!this.records.length) throw new Error('请先完成一轮对话，再创建分支');
    const sourceId = this.threadId;
    await this.send('/fork');
    // The native TUI prints this command only after the detached writer has
    // released its reservation and finished its final title write.
    for (const end = Date.now() + 15000; Date.now() < end && !this.closed;) {
      const plain = (this.output || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
      const id = plain.match(/(?:Forked \(|已分叉（)([a-f0-9-]{36})(?:\)|）)/)?.[1];
      if (id && id !== sourceId) {
        if (this.threadId !== sourceId) throw new Error('DSH 分支期间前台会话已改变');
        return { home: this.options.home, sessionId: id };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('DSH 尚未确认分支完成，请查看终端');
  }
  // 首句保护：全新家目录第一次起终端有开场动画，三个就绪信号到齐时打进去的字仍会被吃掉（S2 3 次里 3 次）。
  // 结构化交接拉起的终端再要求画面静止 readyQuietMs（默认 1 秒）；一直不静止最多多等 readyQuietMaxMs（默认 8 秒）。
  // 群聊 DSH 终端启动没成功（超时、撞写锁、启动前退出、startup failed）：一个字都没贴进去，按「没发出」退回，卡片给重新发送。
  notStartedError(error) {
    const why = error?.code === 'DSH_LOCK_BUSY' ? '上一个 DSH 进程还占着这个会话的写入锁'
      : error?.code === 'DSH_EXITED' ? 'DSH 终端启动前就退出了' : String(error?.message || 'DSH 终端没有启动好');
    return Object.assign(new Error(`DSH 终端没能启动好（${why}），消息未发出；可点「打开 CLI」看一眼，再重发这条。`),
      // F1 会把这次进程收掉、成员转休眠：卡片给「恢复后重发」（先恢复成员再发），不给只会落空的「重新发送」（m15 #907 P0-2）。
      { notSent: true, code: 'cli-not-ready', launchCode: error?.code || null, memberSuspended: true });
  }
  composerQuiet() {
    const quietMs = this.launchGuarded ? (Number.isFinite(this.options.readyQuietMs) ? this.options.readyQuietMs : 1000) : 0;
    if (!(quietMs > 0)) return true;
    const now = Date.now();
    this.quietWaitSince ||= now;
    if (now - (this.lastDataAt || 0) >= quietMs) return true;
    const maxMs = Number.isFinite(this.options.readyQuietMaxMs) ? this.options.readyQuietMaxMs : 8000;
    return now - this.quietWaitSince >= maxMs;
  }
  dispose() {
    clearInterval(this.watchdog); clearTimeout(this.startTimer); this.tail?.close(); this.prefWatcher?.close();
    // 会话结束后日志不再写：稍等终端最后几行落盘，再把逐字流式帧删掉（回放与用量统计不读它们）。
    if (this.log && logCompact.isActive(this.log)) {
      logCompact.markInactive(this.log);
      const log = this.log, timer = setTimeout(() => { logCompact.compactEventLog(log).catch(() => {}); }, 5000);
      timer.unref?.();
    }
  }
  // 未创建底层进程时不会收到 onExit。已有进程仍须等它真正退出。
  endBeforeSpawn(error, exitCode) {
    if (this.closed || this.pty) return;
    this.closed = true;
    const info = this.exitInfo = { exitCode, signal: 0 };
    this.fail(error);
    this.dispose();
    queueMicrotask(() => this.emit('exit', info));
  }
  kill() {
    if (this.closed) return;
    const error = new Error('DSH CLI 已关闭');
    if (!this.pty) return this.endBeforeSpawn(error, 0);
    this.closed = true;
    this.fail(error);
    this.dispose();
    this.pty.kill();
  }
}
function readDshCliRecords(file) {
  const view = Object.create(DshCliSession.prototype);
  EventEmitter.call(view);
  // 回放会走到用量、后台任务的记账（request/context、job/*）：这几项也要有初值，否则休眠会话的卡片整份读不出来。
  Object.assign(view, { options: {}, records: [], runtime: {}, seen: new Set(), seenFloor: 0, contentRevision: 0, pendingSteers: [],
    usageTotals: { input: 0, output: 0, cached: 0, total: 0 }, contextWindow: null, contextUsed: null, jobs: new Map() });
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.type === 'bound') {
      view.threadId = row.sessionId; view.records = []; view.seen = new Set(); view.seenFloor = 0;
      for (const event of row.events || []) view.event(event, true);
    } else if (row.type === 'event' && row.sessionId === view.threadId) view.event(row.event, true);
  }
  return view;
}
// 撞写锁的屏幕字样（只在结构化交接拉起的终端上用）。黄区真机（DSH 0.2.1-rc.2 + dsh-tui 0.16.1，3 次里 3 次）：
//   dsh-tui startup failed: dsh-tui: cannot resume session "<id>": session "<id>" is already owned by an active write handle — …
// 随后以退出码 1 退出；事件日志只有 ready、没有 bound。其余措辞按常见写法宽松匹配，防版本改字。
const DSH_LOCK_BUSY_RE = /already owned by an active write handle|mounted by another TUI terminal|holding the session mount ledger|active write handle|(?:session|会话)[^\r\n]{0,40}(?:is locked|locked by|already (?:open|in use|attached)|in use by another|被占用|已被锁定|正在被其他)|(?:another|second) (?:writer|process|instance)[^\r\n]{0,40}(?:session|lock)|write lock|写入锁|写锁/i;
// 接回原会话失败、且原因是会话读不出来（不是写锁）：DSH 的报错字样。真机整句待 S31D 重跑取回后核对，这里留扩展口。
const DSH_RESUME_MISSING_PATTERNS = [/not found/i, /does ?n[o']t exist/i, /no such/i, /unknown session/i, /no (?:stored )?(?:session )?log/i];
function dshResumeMissingText(output) {
  const plain = String(output || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const at = plain.search(/cannot resume session/i);
  if (at < 0 || dshLockBusyText(plain)) return '';
  const line = plain.slice(at, at + 400);
  return DSH_RESUME_MISSING_PATTERNS.some(re => re.test(line)) ? line.replace(/\s+/g, ' ').trim() : '';
}
function dshLockBusyText(output) {
  const plain = String(output || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const m = DSH_LOCK_BUSY_RE.exec(plain);
  return m ? plain.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40).replace(/\s+/g, ' ').trim() : '';
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
function readDshCliTranscript(file, options = {}) {
  return readDshCliRecords(file).readTranscript(options);
}
module.exports = { DshCliSession, readDshCliTranscript, sameSubmittedText, dshLockBusyText, dshResumeMissingText, DSH_RESUME_MISSING_PATTERNS };
