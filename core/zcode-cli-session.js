'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { JsonlTail } = require('./jsonl-tail');
const { captureClaudeMessage, claudeTranscriptTurns } = require('./claude-native-transcript');
const paste = require('./pty-prompt-submit');

// 群聊里的 ZCode 成员（2026-12-12）：真实的 zcode 终端界面负责执行和记录，Hub 只做三件事——
//   2. 读 zcode 的钩子（会话目录 hub-cli/<编号>/hooks.jsonl）：SessionStart 给原生编号、UserPromptSubmit 是这一轮开始、
//      Stop 是这一轮结束并带着完整回答（responseText）；
//   3. 用钩子里的提问与回答拼出卡片记录，群聊按这一轮的回答结算。
// 钩子的写法见 core/zcode-acp-profile.js hookSettings（node -e 内联，不依赖安装目录里的脚本）。
const ESC = '\x1b';
const strip = s => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b[()][A-Z0-9]/g, '');
const norm = s => String(s || '').replace(/\r\n?/g, '\n').trim();
// 钩子里的工作目录和 Hub 记的可能只差大小写（Windows 盘符、目录名不分大小写；审查 P1-2）。
const samePath = (a, b) => {
  const x = path.resolve(String(a || '')), y = path.resolve(String(b || ''));
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
};

class ZcodeCliSession extends EventEmitter {
  constructor(options) {
    super(); this.options = options; this.isCliProvider = true; this.closed = false;
    this.runtime = { connection: 'starting', state: 'starting', epoch: 1, turnId: null };
    this.threadId = null; this.records = []; this.hookTurns = []; this.contentRevision = 0; this.screen = '';
    const home = options.home;
    this.directory = path.join(home, '.zcode', 'hub-cli', randomUUID());
    fs.mkdirSync(this.directory, { recursive: true });
    this.hookFile = path.join(this.directory, 'hooks.jsonl');
    fs.writeFileSync(this.hookFile, '');
    // 会话的提问与回答另存一份（钩子文件每个进程一份），重启后按原生编号接回卡片记录。
    this.manifest = path.join(home, '.zcode', 'hub-cli-history.jsonl');
    if (options.resumeId) this.loadHistory(options.resumeId);
  }
  get pid() { return this.pty?.pid || null; }
  onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
  onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
  resize(cols, rows) { this.cols = cols; this.rows = rows; this.pty?.resize(cols, rows); }
  write(data) { if (this.closed) throw new Error('CLI 已退出'); this.pty?.write(data); }
  apply(patch) { this.runtime = { ...this.runtime, ...patch }; this.emit('state', this.runtime); }
  lifecycle(type, extra = {}) {
    this.emit('lifecycle', { type, hubSessionId: this.options.id, kind: this.options.kind,
      threadId: this.threadId, turnId: this.runtime.turnId, signalSource: 'provider-cli', ...extra });
  }
  changed() { this.contentRevision++; this.emit('items'); }
  start() { return this.ready ||= this.launch(); }
  async launch() {
    if (this.closed) throw new Error('ZCode 已关闭');
    this.hookTail = new JsonlTail(this.hookFile, event => { try { this.observe(event); } catch (error) { this.fail(error); } }, { onError: error => this.fail(error) });
    await this.hookTail.start();
    if (this.closed) throw new Error('ZCode 已关闭');
    const args = [...this.options.launch.args, '--mode', this.options.terminalMode || 'yolo'];
    if (this.options.resumeId) args.push('--resume', this.options.resumeId);
    const ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    this.startTimer = setTimeout(() => this.fail(new Error('ZCode 启动未确认，请查看终端')), 60000);
    try {
      this.pty = require('./pty-host').spawnPty(require('node-pty'), this.options.launch.command, args, { cwd: this.options.cwd,
        env: { ...this.options.launch.env, AI_HUB_PROVIDER_HOOK_LOG: this.hookFile }, cols: this.cols || 120, rows: this.rows || 30,
        name: 'xterm-256color', useConpty: true, conptyInheritCursor: false });
      require('./pty-process-owner').recordPtySpawn(this.pty);
    } catch (error) { this.dispose(); this.readyReject(error); return ready; }
    this.pty.onData(data => {
      this.emit('data', data);
      this.output = ((this.output || '') + data).slice(-20000);
      this.screen = (this.screen + data).slice(-20000);
      if (this.runtime.connection === 'starting') this.checkReady();
    });
    this.pty.onExit(info => { this.closed = true; this.dispose(); this.fail(new Error('ZCode 已退出')); this.emit('exit', info); });
    return ready;
  }
  // 屏幕上出现底部状态栏才算连上（输入框已就绪，贴进去的字不会丢）。原生编号不等：新会话的 SessionStart 要到第一条消息提交时才有
  // （zcode 首条消息时才真正建会话，2026-12-12 探针实测），恢复的会话启动时就有。
  checkReady() {
    if (this.closed || this.runtime.connection !== 'starting') return;
    if (!require('./zcode-acp-profile').terminalReady(strip(this.screen).slice(-4000))) return;
    clearTimeout(this.startTimer);
    this.apply({ connection: 'connected', state: 'idle' });
    this.readyResolve?.();
  }
  fail(error) {
    clearTimeout(this.startTimer); this.readyReject?.(error); this.pending?.reject(error);
    if (this.pending) clearTimeout(this.pending.timer); this.pending = null;
    this.apply({ connection: 'disconnected', state: 'failed', reason: error.message }); this.emit('action-error', error.message);
  }
  observe(event) {
    if (this.closed || !event || !event.sessionId || !samePath(event.cwd, this.options.cwd)) return;
    const name = event.hookEventName;
    if (name === 'SessionStart') {
      if (!this.threadId && this.options.resumeId && event.sessionId !== this.options.resumeId)
        return this.fail(new Error('ZCode 恢复返回了不同的会话，未继续发送'));
      this.bind(event);
      return;
    }
    if (!this.threadId) this.bind(event);
    if (event.sessionId !== this.threadId) return;
    if (name === 'UserPromptSubmit') {
      const text = norm(event.prompt);
      if (!text) return;
      const at = Date.parse(event.timestamp) || Date.now();
      const mine = this.pending && norm(this.pending.text) === text;
      this.hookTurn = { id: randomUUID(), at, text, submissionId: mine ? this.pending.id : null };
      this.hookTurns.push(this.hookTurn);
      require('./native-history-cap').trimTail(this.hookTurns);
      this.addRecord(this.hookTurn);
      this.apply({ state: 'running', turnId: this.hookTurn.id });
      this.lifecycle('prompt-submitted', { text, submittedAt: at, clientSubmissionId: mine ? this.pending.id : null });
      this.lifecycle('turn-started', { startedAt: at });
      if (mine) {
        clearTimeout(this.pending.timer);
        this.pending.resolve({ ok: true, sendStatus: 'ok', acknowledgementSource: 'provider-cli', threadId: this.threadId, turnId: this.runtime.turnId,
          acknowledgementTurnId: this.runtime.turnId, clientSubmissionId: this.pending.id });
        this.pending = null;
      }
      this.changed();
    } else if (name === 'Stop') {
      if (!this.hookTurn) return;
      const completedAt = Date.parse(event.timestamp) || Date.now();
      if (completedAt < this.hookTurn.at) return;
      const text = String(event.responseText ?? event.responsePreview ?? '');
      this.lastOutcome = { hubSessionId: this.options.id, threadId: this.threadId, turnId: this.runtime.turnId,
        signalSource: 'provider-cli', text, completedAt, finality: 'provider_final', status: 'completed' };
      this.apply({ state: 'completed', completedAt });
      this.hookTurn.outcome = this.lastOutcome;
      this.finishRecord(this.hookTurn, text, completedAt);
      this.lifecycle('turn-complete', this.lastOutcome);
      this.hookTurn = null; this.changed();
    }
  }
  bind(event) {
    if (this.threadId === event.sessionId) return;
    this.threadId = event.sessionId;
    this.emit('bound', { threadId: this.threadId, cwd: event.cwd, model: this.options.model });
  }
  addRecord(turn) {
    const record = { userMessageId: turn.id, turnId: turn.id, submissionId: turn.submissionId, text: turn.text, createdAt: turn.at, status: 'running', accepted: true };
    this.records.push(record);
    require('./native-history-cap').trimRecords(this.records);
  }
  // persist=false：重启时按旧记录补回卡片，不再写回历史文件（审查 P2-1：写回会多出编号为空的重复行）。
  finishRecord(turn, text, completedAt, { persist = true } = {}) {
    const record = this.records.find(r => r.turnId === turn.id);
    if (!record) return;
    Object.assign(record, { status: 'completed', completedAt, finalText: text });
    captureClaudeMessage(record, { type: 'assistant', message: { id: turn.id + ':answer', role: 'assistant', content: [{ type: 'text', text }] } });
    if (!persist) return;
    try {
      fs.appendFileSync(this.manifest, JSON.stringify({ sessionId: this.threadId, at: turn.at, text: turn.text, answer: text, completedAt }) + '\n', { mode: 0o600 });
    } catch (_) { /* 只影响重启后卡片里的旧轮次，不影响这一轮结算 */ }
  }
  loadHistory(sessionId) {
    let text = '';
    try { text = fs.readFileSync(this.manifest, 'utf8'); } catch { return; }
    for (const line of text.split(/\r?\n/)) {
      let row; try { row = JSON.parse(line); } catch { continue; }
      if (row?.sessionId !== sessionId) continue;
      const turn = { id: randomUUID(), at: row.at, text: row.text, submissionId: null };
      this.addRecord(turn); this.finishRecord({ ...turn }, row.answer || '', row.completedAt, { persist: false });
    }
  }
  async send(text, options = {}) {
    await this.start();
    if (this.closed || this.runtime.connection !== 'connected') throw Object.assign(new Error('ZCode 未连接，消息未发送'), { notSent: true });
    if (this.pending || ['running', 'waiting'].includes(this.runtime.state)) throw Object.assign(new Error('ZCode 仍在执行，请在终端处理或等待完成'), { notSent: true });
    if (options.attachments?.length) throw Object.assign(new Error('请在 ZCode 终端中添加附件'), { notSent: true });
    const id = options.clientSubmissionId || randomUUID();
    let entry = null;
    const promise = new Promise((resolve, reject) => { entry = { id, text, resolve, reject, timer: null }; });
    // 粘贴期间进程退出时 fail() 会先 reject 这个 promise，那时还没人等它：先挂上空的接收，调用方 await 照样拿到拒绝（审查 P1-3）。
    promise.catch(() => {});
    this.pending = entry;
    try {
      options.beforeStart?.();
      this.output = '';
      // 括号粘贴，多行消息整段进输入框（和 pi 终端同一套，core/pty-prompt-submit.js）。Hub 自带的 ConPTY 会把粘贴里的换行（LF）
      // 变成 Ctrl+Enter 键，zcode 开着 kitty 键盘协议，收到的是 [13;5u 这类键码、原样进了消息（2026-12-12 探针实测）；换成 CR 后当换行。
      const body = String(text).replace(/\r\n?/g, '\n');
      await paste.writeBracketedPaste({ writeToSession: (_id, chunk) => this.write(chunk) }, this.options.id, this.pty?.hubBundledConpty ? body.replace(/\n/g, '\r') : body);
      await paste.waitForPasteSettled({ settleMs: paste.computeSettleMs(body.length), echoNeedle: paste.echoNeedle(body), readOutputSince: () => this.output });
      this.write('\r');
    } catch (error) {
      // 粘贴期间进程退出 / 被关掉：fail()、kill() 可能已清掉占位（审查 P1-3），只清自己的占位。
      if (this.pending === entry) { clearTimeout(entry.timer); this.pending = null; }
      throw Object.assign(error, { notSent: true });
    }
    // 回车发出后才开始计 15 秒确认：长消息分块粘贴、等回显的时间不占确认时限。
    // 超时如实报未确认，同时释放占位（真在运行时 runtime.state 的检查照样拦得住）。
    if (this.pending === entry) entry.timer = setTimeout(() => { if (this.pending === entry) this.pending = null; entry.resolve({ ok: false, sendStatus: 'stuck', unconfirmed: true }); }, 15000);
    return promise;
  }
  readTranscript(options = {}) {
    const records = options.turnId ? this.records.filter(r => r.turnId === options.turnId) : this.records;
    const cards = claudeTranscriptTurns(options.latestTurn ? records.slice(-1) : records).map(card => {
      const record = records.find(r => r.userMessageId === (card.userMessageId || card.id));
      const identity = { providerTurnId: record?.turnId || null, clientSubmissionId: record?.submissionId || null };
      return { ...card, ...identity, source: 'zcode-cli', kind: 'glm',
        ...(card.displayMessages ? { displayMessages: card.displayMessages.map(m => ({ ...m, ...identity })) } : {}) };
    });
    return Number.isFinite(options.limit) ? options.fromTail === false ? cards.slice(0, options.limit) : cards.slice(-options.limit) : cards;
  }
  blocks() { return this.readTranscript({ latestTurn: true }).filter(c => c.role === 'assistant').slice(-1).map(c => ({ type: 'text', text: c.text || '' })); }
  finalText() { return this.blocks().map(b => b.text).join('\n'); }
  async configure({ model, effort } = {}) {
    if (effort !== undefined) throw new Error('ZCode 的思考设置请在终端里调整');
    if (model !== undefined && model !== this.options.model) throw new Error('群聊里的 ZCode 换模型请新建成员');
    return { modelId: this.options.model, displayName: this.options.model };
  }
  async reconcile() { if (this.runtime.connection !== 'connected') throw new Error('请先恢复 CLI 连接'); return this.runtime; }
  async readOutcome(turnId) { return this.lastOutcome?.turnId === turnId ? this.lastOutcome : null; }
  // 停止这一轮：zcode 界面里 Esc 是中断当前回答（Ctrl+C 在空闲时会退出程序，不用）。
  async interrupt() {
    if (!['running', 'waiting'].includes(this.runtime.state) || this.interruptedTurn === this.runtime.turnId) return;
    this.interruptedTurn = this.runtime.turnId; this.write(ESC);
    const turn = this.hookTurn;
    setTimeout(() => {
      if (this.closed || !turn || this.hookTurn !== turn) return;
      this.lastOutcome = { hubSessionId: this.options.id, threadId: this.threadId, turnId: turn.id, signalSource: 'provider-cli', text: '',
        completedAt: Date.now(), finality: 'provider_final', status: 'interrupted' };
      turn.outcome = this.lastOutcome;
      const record = this.records.find(r => r.turnId === turn.id);
      if (record) Object.assign(record, { status: 'interrupted', completedAt: this.lastOutcome.completedAt });
      this.apply({ state: 'interrupted', completedAt: this.lastOutcome.completedAt }); this.lifecycle('turn-aborted', this.lastOutcome);
      this.hookTurn = null; this.changed();
    }, 1500);
  }
  async fork() { throw new Error('群聊里的 ZCode 成员暂不支持分支'); }
  dispose() { clearTimeout(this.startTimer); this.hookTail?.close(); }
  kill() {
    this.closed = true; this.readyReject?.(new Error('CLI 已关闭')); this.dispose();
    if (this.pending) { clearTimeout(this.pending.timer); this.pending.reject(new Error('CLI 已关闭')); this.pending = null; }
    this.pty?.kill();
  }
}
module.exports = { ZcodeCliSession, strip };
