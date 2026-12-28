'use strict';
//
// 两类候选，同一会话同一时刻只出一张卡：
//   断了的：上一个 Hub 退出时（一键更新、崩溃、关机、手动重启）这个会话开着，记录停在半路或挂着后台命令。
//           线索是本服务每分钟写的 <数据目录>/auto-resume/live-<进程号>.json（正常退出也不删，下一个 Hub 读完才删）。
//           中断标识 hub-<旧 Hub 进程号>，与手动「重启 Hub」续作（core/hub-restart.js）认领同一个键，只会续一次。
//   停住的：有进程、空闲超过判停线的会话（core/auto-resume/patrol-judge.js），隔一轮再判一次还停着才出卡。
// 群聊成员不进清单（由群聊、小队自己的续作处理）；CLI 已退回终端的会话不进清单（错误提示上的「重启并重发」负责）。
// 续跑本身由界面发起：prepare 现读重判并认领 → 界面唤醒、经 session:send-prompt 提交闭环发出 → settle 按结果收尾。
// 自动续跑（W5，2026-12-12）：白名单里的原因（外壳或 Hub 自己断的，见 auto-resume/decide.js autoResumeDecision）卡上带 autoAt，
// 界面倒计时 60 秒（可取消、可对单个会话关掉）到点走同一条 prepare → 发送 → settle；同一会话连续自动续 3 次还没正常答完就只提醒。
// Codex / DSH 等非 Claude 后端不读记录：心跳带上「本轮在跑」和最近一次失败事件，巡逻用 judgeStructured 判。
const fs = require('node:fs');
const path = require('node:path');
const { summarize, readTailEntries } = require('./auto-resume/transcript-state');
const { judgeStall, judgeStructured, LABEL, faultFields } = require('./auto-resume/patrol-judge');
const { patrolResumeText, autoResumeDecision, AUTO_DELAY_MS, MAX_AUTO_IN_A_ROW } = require('./auto-resume/decide');
const claims = require('./auto-resume/claims');
const { RatePlan, WINDOW } = require('./auto-resume/rate-plan');
const { countPendingBackground } = require('./background-tasks-pending');
const { locateTranscript } = require('./unfinished-turn');
const { isClaudeFamily } = require('./ai-kinds');

const LIVE_PREFIX = 'live-';
const DAY = 24 * 3600_000;
const OWNER = 'user-button';
// 连续自动续的计数 6 小时没再涨就作废（低开销模式不巡逻、看不到「正常答完」时，计数也不会永久卡在上限）。
const AUTO_COUNT_TTL_MS = 6 * 3600_000;
// 这几种判定说明会话已正常往下走（答完一轮、在等拍板、用户按了停止），连续自动续的计数清零。
// 「用户最近操作过」「之后又开工了」不算：自动续跑发出的「继续」本身就会刷新输入时刻、开出新回合，算了上限就永远到不了。
const RESET_CODES = new Set(['delivered', 'asking-user', 'user-stop']);
// 自动发出后这么久以内的输入时刻视为自动续跑自己写进去的，不当用户接手。
const AUTO_SEND_SLACK_MS = 15_000;

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const baseKind = kind => String(kind || '').replace(/-resume$/, '');

function readState(meta, fsModule = fs, dataDir) {
  const file = locateTranscript(meta, fsModule, dataDir);
  if (!file) return null;
  const entries = readTailEntries(file, { fsModule });
  if (!entries.length) return null;
  const state = summarize(entries);
  // 后台命令数用 1-4 的判定（认 tool-use-id 与 task-id，CodeAgent 记录也能对上）。
  state.bgPending = countPendingBackground(entries).pending;
  return state;
}

// 停在哪一步：按记录最后一条的形态说（与 1-1「上轮未完成」同一套说法）；认不出时用判停原因。
const STEP_TEXT = {
  'tool-pending': '工具调用发出后没有结果',
  'tool-result-unanswered': '工具已返回结果，AI 没有接着回复',
  'notification-unanswered': '收到后台任务通知，AI 没有处理',
  'message-unanswered': '收到消息，AI 没有回复',
  'assistant-thinking': '思考到一半',
  'partial-reply': '回复写到一半',
  'api-error': '网络或服务端报错后没接上',
  compact: '压缩后没接上',
};
// 记录最后一条是「[Request interrupted by user]」，而且写在上一个 Hub 开始退出（正常退出记的 quitStartedAt）
// 或最后一次心跳（崩溃、被强杀时只有每分钟的心跳）之后：Hub 一退出，CLI 失去父进程、自己收尾，顺手写下这句（Issue #24：
// CLI 日志 orphan_detected_win32_ppid 后 1–2 秒）。用户在 Hub 退出前按的 Esc 早于这个时刻，仍按用户主动停处理。
const HUB_EXIT_SLACK_MS = 3000;
const IN_FLIGHT_SLACK_MS = 2 * 60_000;
function interruptedByHubExit(state, hub = {}) {
  if (!state || state.lastKind !== 'interrupted' || state.stoppedTool || state.lastAt == null) return false;
  const since = Number(hub.quitStartedAt) || Number(hub.writtenAt) || 0;
  return since > 0 && state.lastAt >= since - HUB_EXIT_SLACK_MS;
}

function stepOf(state, verdict) {
  return STEP_TEXT[state && state.lastKind] || (verdict && verdict.label) || '';
}

class ResumeCandidates {
  constructor({ dataDir, pid = process.pid, isAlive = alive, now = Date.now, fsModule = fs, random, onRateStop,
    listSessions = () => [], factsOf = () => ({}), enabled = () => true, autoEnabled = () => false, draftOf = () => '', onChange = () => {} } = {}) {
    if (!dataDir) throw new Error('续跑候选缺少数据目录');
    // enabled：周期巡逻判停（低开销模式下关；Hub 退出时断了的卡照出，事件触发、不轮询）；
    // autoEnabled：自动续跑全局开关（设置 › 可选功能，默认值见 core/optional-features.js）；
    // draftOf：主进程草稿库里这个会话的草稿（Hub 重启后界面还没加载进内存的草稿也算，审查 r1 P0-4）。
    Object.assign(this, { dataDir, pid, isAlive, now, fs: fsModule, listSessions, factsOf, enabled, autoEnabled, draftOf, onChange });
    this.ownSends = new Map();   // sessionId -> { from, to }：自动续跑自己写进会话的时间窗（这段里的输入时刻不算用户操作）
    this.dir = path.join(dataDir, 'auto-resume');
    this.cards = new Map();      // key -> card
    this.rate = new RatePlan({ now, random, cards: this.cards, onStop: onRateStop,
      onReschedule: () => { this._saveInterrupted(); this._emit(); } });
    this.pendingStall = new Map(); // sessionId -> since（第一次判停的停顿时刻）
    this.dismissed = new Set();  // key
    this.interruptedFile = path.join(this.dir, 'interrupted.json');
    this.autoFile = path.join(this.dir, 'auto.json');
    this.autoOff = new Set();    // 单独关了自动续跑的会话
    this.autoCounts = {};        // sessionId -> { n, at }：连续自动续了几次
    this.autoSuspended = new WeakSet();
    this.faults = [];
    this.paused = {};
    this.quotaAttempts = {};
    this._loadAuto();
    this._loadInterrupted();
    this.oldProbes = new Map(this.rate.sent);
  }

  // —— 自动续跑：单会话开关与连续次数（auto-resume/auto.json） ——
  _loadAuto() {
    try {
      const data = JSON.parse(this.fs.readFileSync(this.autoFile, 'utf8'));
      for (const id of Array.isArray(data.off) ? data.off : []) if (typeof id === 'string') this.autoOff.add(id);
      if (Array.isArray(data.faults)) this.faults = data.faults;
      this.paused = data.paused || {};
      this.quotaAttempts = data.quotaAttempts || {};
      if (data.counts && typeof data.counts === 'object') this.autoCounts = data.counts;
    } catch { /* 第一次没有 */ }
  }
  _saveAuto() { try { this._write(this.autoFile, { off: [...this.autoOff], counts: this.autoCounts, faults: this.faults, paused: this.paused, quotaAttempts: this.quotaAttempts }); } catch { /* 只影响重启后是否记得 */ } }
  _autoCount(sessionId) {
    const c = this.autoCounts[sessionId];
    return c && this.now() - (Number(c.at) || 0) < AUTO_COUNT_TTL_MS ? Number(c.n) || 0 : 0;
  }
  _resetAutoCount(sessionId) {
    if (!this.autoCounts[sessionId]) return;
    delete this.autoCounts[sessionId]; this._saveAuto();
  }
  // 这个输入时刻是不是自动续跑自己写进去的（终端会话发「继续」会刷新输入时刻）。
  isOwnInput(sessionId, at) {
    const w = this.ownSends.get(sessionId);
    const t = Number(at) || 0;
    if (!w) return false;
    // 没收尾（界面在 settle 前重载等）的时间窗最多算到会话短租约到期（审查 r2 P2-2），不会一直吞掉之后的真实敲键。
    const end = w.to || Math.min(this.now(), w.from + claims.LEASE_TTL_MS);
    return t >= w.from - 1000 && t <= end + AUTO_SEND_SLACK_MS;
  }
  // 计数清零的依据：正常答完一轮（Claude 记录判 delivered / 在等拍板 / 用户停；Codex / DSH 看最后一次自动发之后收到回合完成事件），
  // 或用户在最后一次自动发之后亲手发过东西（自动发自己写进去的输入时刻已在 factsOf 里排除）。
  _maybeResetAutoCount(sessionId, verdict, facts = {}, structured = false) {
    const c = this.autoCounts[sessionId];
    if (!c) return;
    const sentAt = Number(c.at) || 0;
    const userAfter = Number(facts.userInputAt) > sentAt && !this.isOwnInput(sessionId, facts.userInputAt);
    const doneAfter = structured ? Number(facts.turnCompletedAt) > sentAt : RESET_CODES.has(verdict && verdict.code);
    if (userAfter || doneAfter) this._resetAutoCount(sessionId);
  }
  // 同一类连接故障在 15 分钟内波及三个会话，暂停 30 分钟。只存错误类别，不存报错原文。
  _trackFault(card, sig) {
    const now = this.now();
    this.faults = this.faults.filter(f => now - f.at < 15 * AUTO_DELAY_MS && !(f.sig === sig && f.id === card.sessionId));
    this.faults.push({ id: card.sessionId, sig, at: now });
    if (this.faults.filter(f => f.sig === sig).length >= 3 && !(this.paused[sig] > now)) {
      this.paused[sig] = now + 30 * AUTO_DELAY_MS;
      for (const c of this.cards.values()) {
        if (c.faultSig === sig && c.autoAt) this._defer(c, this.paused[sig]);
      }
    }
    this._saveAuto();
    card.faultSig = sig;
  }
  _defer(card, until) {
    if (!(until > this.now())) return;
    card.holdUntil = Math.max(card.holdUntil || 0, until);
    card.autoAt = Math.max(card.autoAt, until + AUTO_DELAY_MS);
  }
  _quotaAvailable(id, resetAt) {
    try { return this.quotaAttempts[id] !== resetAt && !this.factsOf(id)?.nativeQuota; }
    catch { return false; }
  }
  // 给卡片定自动续跑：白名单原因 + 全局开 + 会话没关 + 没到连续上限 → autoAt = 现在 + 60 秒；否则记下为什么只提醒。
  _withAuto(card, verdict, { waiting = false } = {}) {
    let decision;
    const quota = verdict.action === 'quota' && verdict.resetAt && this._quotaAvailable(card.sessionId, verdict.resetAt);
    try { decision = autoResumeDecision(verdict, { quotaReady: !!quota, enabled: !!this.autoEnabled(), sessionOff: this.autoOff.has(card.sessionId), count: this._autoCount(card.sessionId) }); }
    catch { decision = { auto: false, code: 'error', reason: '自动续跑判定出错，只提醒' }; }
    // Hub 退出那一刻停在等授权 / 等选择上（审查 r1 P1-2）：重开后只提醒，不替用户点「继续」。
    if (decision.auto && waiting) decision = { auto: false, code: 'needs-input', reason: 'Hub 退出时在等你授权或选择' };
    if (decision.auto) {
      card.autoAt = this.now() + AUTO_DELAY_MS;
      card.autoReason = decision.reason;
      delete card.autoOffReason;
      const count = this._autoCount(card.sessionId);
      if (verdict.cause === 'api-error' || quota) {
        if (count) this._defer(card, Number(this.autoCounts[card.sessionId].at) + ([0, 5, 15][count] - 1) * AUTO_DELAY_MS);
        if (verdict.faultSig) {
          this._trackFault(card, verdict.faultSig);
          this._defer(card, this.paused[verdict.faultSig]);
        }
      }
      if (quota) {
        card.resetAt = verdict.resetAt;
        this._defer(card, card.resetAt);
        if (!card.holdUntil) card.action = 'remind';
      }
    }
    else { delete card.autoAt; card.autoOffReason = decision.reason; card.autoOffCode = decision.code; }
    return card;
  }
  autoSettings(sessionId) { return { enabled: !!this.autoEnabled(), sessionOn: !this.autoOff.has(sessionId), count: this._autoCount(sessionId), max: MAX_AUTO_IN_A_ROW }; }
  _stripAuto(card, code, reason) {
    if (!card || !card.autoAt) return false;
    delete card.autoAt; card.autoOffReason = reason; card.autoOffCode = code;
    return true;
  }
  // 倒计时里点「取消」：这张卡改回只提醒（续跑按钮照旧可点）。
  cancelAuto(key) {
    const card = this.cards.get(key);
    if (!card) return { ok: false, message: '这条提醒已经没了' };
    delete card.autoAt; card.autoOffReason = '已取消这次自动续跑'; card.autoOffCode = 'cancelled';
    this._saveInterrupted(); this._emit();
    return { ok: true };
  }
  // 这个会话的倒计时一律改回只提醒：用户按了停止、在输入框打字 / 在终端敲键（审查 r1 P0-4、P1-2）。
  cancelSessionAuto(sessionId, code = 'user-active', reason = '倒计时期间你在这个会话里操作过') {
    let changed = this.rate.sent.delete(sessionId);
    for (const card of this.cards.values()) if (card.sessionId === sessionId && this._stripAuto(card, code, reason)) changed = true;
    if (changed) { this._saveInterrupted(); this._emit(); }
    return { ok: true, changed };
  }
  // 会话被关闭（休眠）或永久删除（审查 r1 P1-3）：这个会话的卡全撤，不再把用户刚关掉的会话唤醒；永久删除连带清掉开关与计数。
  forgetSession(sessionId, { deleted = false } = {}) {
    if (!sessionId) return { ok: false };
    let changed = this.rate.sent.delete(sessionId);
    for (const card of [...this.cards.values()]) if (card.sessionId === sessionId) { this.cards.delete(card.key); changed = true; }
    this.pendingStall.delete(sessionId);
    this.ownSends.delete(sessionId);
    if (deleted) { this.autoOff.delete(sessionId); delete this.autoCounts[sessionId]; delete this.quotaAttempts[sessionId]; this._saveAuto(); }
    if (changed) { this._saveInterrupted(); this._emit(); }
    return { ok: true, changed };
  }
  // 全局开关被关掉：倒计时中的卡当场改回只提醒（打开时不给已有的卡补倒计时，只管之后新出的）。
  autoSwitchChanged() {
    if (this.autoEnabled()) return;
    let changed = this.rate.sent.size > 0;
    this.rate.sent.clear();
    for (const card of this.cards.values()) if (card.autoAt) { delete card.autoAt; card.autoOffReason = '设置里关了自动续跑'; card.autoOffCode = 'global-off'; changed = true; }
    if (changed) { this._saveInterrupted(); this._emit(); }
  }
  // 单个会话的自动续跑开关；关掉时这个会话倒计时中的卡一并改回只提醒。
  setSessionAuto(sessionId, on) {
    if (!sessionId) return { ok: false, message: '缺少会话' };
    if (on) this.autoOff.delete(sessionId); else this.autoOff.add(sessionId);
    this._saveAuto();
    let changed = !on && this.rate.sent.delete(sessionId);
    for (const card of this.cards.values()) {
      if (card.sessionId !== sessionId) continue;
      if (!on && card.autoAt) { delete card.autoAt; card.autoOffReason = '这个会话关了自动续跑'; card.autoOffCode = 'session-off'; changed = true; }
      // 恢复：已有卡上「这个会话关了」的标记一并清掉，在跑一览的「恢复自动续跑」按钮随之消失（审查 r2 P1-2）。
      if (on && card.autoOffCode === 'session-off') { delete card.autoOffCode; delete card.autoOffReason; changed = true; }
    }
    if (changed) { this._saveInterrupted(); }
    this._emit();
    return { ok: true, on: !!on };
  }

  // —— 存取 ——
  _write(file, data) {
    this.fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${this.pid}.tmp`;
    this.fs.writeFileSync(tmp, JSON.stringify(data));
    this.fs.renameSync(tmp, file);
  }
  _loadInterrupted() {
    try {
      const data = JSON.parse(this.fs.readFileSync(this.interruptedFile, 'utf8'));
      this.rate.restore(data.rateSent);
      for (const card of Array.isArray(data.cards) ? data.cards : []) {
        if (!card || !card.key || this.now() - (card.createdAt || 0) >= 7 * DAY) continue;
        // 上一个 Hub 留下的倒计时：先按现在的开关与连续上限复核（审查 r1 P1-4），还能续的重新给满 60 秒，别一启动就发。
        if (card.autoAt) {
          if (!this.autoEnabled()) this._stripAuto(card, 'global-off', '设置里关了自动续跑');
          else if (this.autoOff.has(card.sessionId)) this._stripAuto(card, 'session-off', '这个会话关了自动续跑');
          else if (card.cause === 'rate') {
            if (claims.peekClaim(this.dataDir, card.sessionId, card.interruption)) continue;
            // 已过期的计划在重开后也给一段取消时间，不能直接唤醒会话。
            if (!this.rate.expired(card) && card.autoAt <= this.now()) {
              card.autoAt = Math.min(this.now() + AUTO_DELAY_MS, card.rateStart + WINDOW);
            }
          }
          else if (this._autoCount(card.sessionId) >= MAX_AUTO_IN_A_ROW) this._stripAuto(card, 'max', `已连续自动续了 ${MAX_AUTO_IN_A_ROW} 次还没接上，改为提醒`);
          else card.autoAt = Math.max(card.autoAt, this.now() + AUTO_DELAY_MS);
        }
        this.cards.set(card.key, card);
      }
      for (const key of Array.isArray(data.dismissed) ? data.dismissed : []) this.dismissed.add(key);
    } catch { /* 第一次没有 */ }
  }
  _saveInterrupted() {
    const cards = [...this.cards.values()].filter(c => c.source === 'hub' || c.source === 'rate');
    const keep = new Set(cards.map(c => c.key));
    try { this._write(this.interruptedFile, { cards, rateSent: [...this.rate.sent.values()], dismissed: [...this.dismissed].filter(k => keep.has(k)) }); } catch { /* 只影响重启后卡片是否还在 */ }
  }

  // Hub 开始退出（before-quit 第一次）：记下退出时刻，写最后一次心跳，之后不再覆盖。
  // 退出途中 PTY 会被逐个收尾、会话变成休眠或被移出清单，再写会把正在回答的会话从清单里丢掉；
  // 记下的退出时刻用来认出「CLI 在 Hub 退出时自己写下的 [Request interrupted by user]」（Issue #24）。
  markQuitting() {
    if (this.quitStartedAt) return;
    this.quitStartedAt = this.now();
    this.writeHeartbeat({ final: true });
  }

  // 停止后，下一次心跳前也可能崩溃。只补本进程已有记录，不刷新其他会话的时间，
  // 不重新遍历所有会话采集状态，不让退出途中的 CLI 收尾覆盖封存现场。
  markStopped(sessionId) { this._updateStopped(sessionId, 0); }
  clearStopped(sessionId, startedAt) { this._updateStopped(sessionId, startedAt); }
  _updateStopped(sessionId, startedAt) {
    if (this.quitStartedAt || !sessionId) return;
    const file = path.join(this.dir, `${LIVE_PREFIX}${this.pid}.json`);
    try {
      const saved = JSON.parse(this.fs.readFileSync(file, 'utf8'));
      if (saved.pid !== this.pid || saved.quitStartedAt || !Array.isArray(saved.sessions)) return;
      const row = saved.sessions.find(s => s?.id === sessionId);
      if (!row) return;
      if (startedAt) {
        // 新回合已经开始。旧的等待授权和失败记录不能随它一起恢复。
        if (!row.stopped) return;
        delete row.stopped;
        delete row.waiting;
        delete row.lastFailure;
        row.turnActive = true;
        row.turnStartedAt = startedAt;
      } else {
        if (row.stopped) return;
        row.stopped = true;
      }
      this._write(file, saved);
    } catch { /* 首次心跳前没有文件；下次正常心跳和退出照常记停止。 */ }
  }

  // 本 Hub 开着哪些会话（非群聊、非内部会话、没休眠的），下一个 Hub 据此找「断了的」。
  // Claude 家族下一个 Hub 读记录判；其余后端（Codex、DSH 等）不读记录，只记「这一刻本轮在跑」和还没接上的失败事件（W5）。
  writeHeartbeat({ final = false } = {}) {
    if (this.quitStartedAt && !final) return;
    const sessions = [];
    for (const s of this.listSessions()) {
      if (!s || s.status === 'dormant' || s.meetingId || s.purpose || s.hiddenFromSidebar) continue;
      const row = { id: s.id, kind: s.kind, title: String(s.title || '').slice(0, 60), transcriptPath: s.transcriptPath || '',
        ccSessionId: s.ccSessionId || '', cwd: s.cwd || '', codeagentConfigDir: s.codeagentConfigDir || '', codeagentPoolAccount: s.codeagentPoolAccount || '' };
      let facts = {};
      try { facts = this.factsOf(s.id) || {}; } catch { facts = {}; }
      // 这一刻停在等授权 / 等选择上：下一个 Hub 出卡只提醒、不自动续（审查 r1 P1-2）。
      if (facts.needsInput) row.waiting = true;
      // 用户按过停止：下一个 Hub 不替他续（审查 b803f0e8 P0-2）。
      if (facts.intent) row.stopped = true;
      if (facts.turnActive) {
        row.turnActive = true;
        row.turnStartedAt = Number(facts.turnStartedAt) || 0;
      }
      if (!isClaudeFamily(baseKind(s.kind))) {
        const failure = facts.lastFailure && Number(facts.lastFailure.at) > Math.max(Number(facts.turnStartedAt) || 0, Number(facts.turnCompletedAt) || 0) ? facts.lastFailure : null;
        if (!facts.turnActive && !failure) continue;
        row.structured = true;
        row.turnActive = !!facts.turnActive;
        if (failure && failure.word !== 'err-rate') row.lastFailure = { at: Number(failure.at), message: String(failure.message || '').slice(0, 300), word: failure.word || null };
      }
      sessions.push(row);
    }
    const data = { pid: this.pid, writtenAt: this.now(), sessions, ...(this.quitStartedAt ? { quitStartedAt: this.quitStartedAt } : {}) };
    try { this._write(path.join(this.dir, `${LIVE_PREFIX}${this.pid}.json`), data); } catch { /* 下一轮再写 */ }
  }

  // 手动「重启 Hub」的现场里列着的会话由 hub-restart 自己续，这里不出卡（它也会认领同一个键）；重启失败取消的现场不算。
  _restartPlanIds(pid) {
    const ids = new Set();
    let names = [];
    try { names = this.fs.readdirSync(path.join(this.dataDir, 'restart')); } catch { return ids; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const plan = JSON.parse(this.fs.readFileSync(path.join(this.dataDir, 'restart', name), 'utf8'));
        if (plan.phase !== 'failed' && Number(plan.ownerPid) === Number(pid)) for (const row of plan.sessions || []) ids.add(row.id);
      } catch { /* 读不了的现场跳过 */ }
    }
    return ids;
  }

  // Hub 启动时调一次：读上一个（已经不在的）Hub 留下的会话清单，判哪些断在半路。
  scanPreviousHubs() {
    let names = [];
    try { names = this.fs.readdirSync(this.dir); } catch { return 0; }
    let added = 0;
    let recovered = false;
    for (const name of names) {
      const m = /^live-(\d+)\.json$/.exec(name);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === this.pid || this.isAlive(pid)) continue;
      const file = path.join(this.dir, name);
      let data = null;
      try { data = JSON.parse(this.fs.readFileSync(file, 'utf8')); } catch { /* 写坏的清单直接删 */ }
      const planned = this._restartPlanIds(pid);
      const interruption = `hub-${pid}`;
      for (const s of (data && Array.isArray(data.sessions)) ? data.sessions : []) {
        if (!s || !s.id) continue;
        if (planned.has(s.id) || claims.peekClaim(this.dataDir, s.id, interruption)) {
          if (this.oldProbes.has(s.id) && this.rate.sent.get(s.id) === this.oldProbes.get(s.id)) {
            this.rate.sent.delete(s.id);
            recovered = true;
          }
          continue;
        }
        if (this.now() - (Number(data.writtenAt) || 0) > 7 * DAY) continue;
        const probe = this.rate.sent.get(s.id);
        if (probe) {
          if (data.writtenAt < probe.at) continue;
          if (!s.turnActive || !(s.turnStartedAt >= probe.at)) continue;
          // 已经有新回合开工的证据，按新回合被 Hub 退出打断来认领。
          if (probe.token) claims.releaseSession(this.dataDir, s.id, probe.token);
          this.rate.sent.delete(s.id);
          recovered = true;
        }
        if ([...this.cards.values()].some(c => c.sessionId === s.id && c.cause === 'rate')) continue;
        // 只有旧限流报错、没有新一轮记录时，以已开工的心跳为准。
        let card = this._judgeInterrupted(s, interruption, data);
        if (probe && !s.stopped && (!card || (card.cause === 'rate' && card.since <= probe.at))) {
          card = this._judgeStructuredInterrupted(s, interruption, data);
        }
        if (card) { this.cards.set(card.key, card); added++; }
      }
      try { this.fs.rmSync(file, { force: true }); } catch { /* 下次再删 */ }
    }
    // 发送后崩溃且无开工证据：保留旧认领，不重发，不再让其他会话等这次探测。
    for (const [id, probe] of this.oldProbes) {
      if (this.rate.sent.get(id) !== probe || (probe.pid && probe.pid !== this.pid && this.isAlive(probe.pid))) continue;
      const s = this.listSessions().find(x => x?.id === id);
      const facts = this.factsOf(id) || {};
      if (facts.turnActive) continue;
      this.rate.sent.delete(id);
      recovered = true;
      if (!s || facts.closed || facts.intent || facts.userInputAt > probe.at || facts.turnCompletedAt >= probe.at) continue;
      const reason = '上次限流续跑是否送达还不确定，请检查会话后手动续跑';
      const card = this._card(s, { source: 'hub', interruption: 'check-' + probe.at, lastAt: probe.at, reason,
        verdict: { structured: true, stalled: true, action: 'remind', cause: 'delivery-unknown', label: '请核对', evidence: reason } });
      this.cards.set(card.key, card);
      added++;
    }
    this.oldProbes.clear();
    if (added || recovered) { this._saveInterrupted(); this._emit(); }
    return added;
  }

  _judgeInterrupted(meta, interruption, hub = {}) {
    if (meta.structured || !isClaudeFamily(baseKind(meta.kind))) return this._judgeStructuredInterrupted(meta, interruption, hub);
    let state;
    try { state = readState(meta, this.fs, this.dataDir); } catch { state = null; }
    if (!state || state.lastAt == null) return null;
    const hubExitInterrupt = interruptedByHubExit(state, hub);
    // 「Hub 退出时正停在这一步上」：心跳记着本轮在跑，或最后一条记录紧挨着退出 / 最后一次心跳；已写回合结束标记的不算（审查 b803f0e8 P1-1）。
    const since = Number(hub.quitStartedAt) || Number(hub.writtenAt) || 0;
    const hubExitInFlight = !state.turnEndSignal && (meta.turnActive === true || (since > 0 && state.lastAt >= since - IN_FLIGHT_SLACK_MS));
    // 进程确定没了：不等判停线（判停线是给活着的会话防误报的），按停在哪一步直接判。
    const verdict = judgeStall(state, { now: state.lastAt + DAY, kind: baseKind(meta.kind), processAlive: false, interruption: 'hub-restart',
      hubExitInterrupt, hubExitInFlight, intent: meta.stopped ? 'stop' : null });
    if (!verdict.stalled) return null;
    return this._card(meta, { source: 'hub', interruption, verdict, lastAt: state.lastAt, step: hubExitInterrupt ? '回答到一半' : stepOf(state, verdict),
      reason: hubExitInterrupt ? 'Hub 退出时这一轮正在回答，命令行被一起结束（记录里的「用户中断」不是你按的）' : 'Hub 退出时没做完（更新、重启或异常退出）' });
  }

  // 非 Claude 后端随上一个 Hub 断掉：心跳里记着「本轮在跑」就是被 Hub 退出带走的；没在跑但有没接上的失败事件，按失败判。
  _judgeStructuredInterrupted(meta, interruption, hub = {}) {
    if (meta.stopped) return null;
    let verdict;
    if (meta.turnActive) {
      verdict = { stalled: true, action: 'remind', cause: 'hub-restart', label: LABEL['hub-restart'], evidence: 'Hub 退出时这一轮正在跑', structured: true };
    } else if (meta.lastFailure) {
      verdict = judgeStructured({ now: Number(meta.lastFailure.at) + DAY, lastFailure: meta.lastFailure, processAlive: false });
    }
    if (!verdict || !verdict.stalled) return null;
    const since = meta.turnActive ? (Number(hub.quitStartedAt) || Number(hub.writtenAt) || this.now()) : Number(meta.lastFailure.at);
    return this._card({ ...meta }, { source: 'hub', interruption, verdict, lastAt: since, step: meta.turnActive ? '回答到一半' : verdict.label,
      reason: meta.turnActive ? 'Hub 退出时这一轮正在跑（更新、重启或异常退出）' : `Hub 退出前这一轮失败了：${verdict.evidence}` });
  }

  _card(meta, { source, interruption, verdict, lastAt, reason, step = '' }) {
    if (verdict.cause === 'rate') {
      interruption = 'stall-' + lastAt;
      source = 'rate';
      step = reason = '限流';
    }
    const card = { key: `${meta.id}|${interruption}`, sessionId: meta.id, kind: meta.kind, title: meta.title || '', source, interruption,
      cause: verdict.cause, label: verdict.label, step: step || verdict.label, action: verdict.action, evidence: verdict.evidence, reason,
      since: lastAt, createdAt: this.now(), ...(verdict.structured ? { structured: true } : {}),
      meta: { transcriptPath: meta.transcriptPath || '', ccSessionId: meta.ccSessionId || '', cwd: meta.cwd || '',
        codeagentConfigDir: meta.codeagentConfigDir || '', codeagentPoolAccount: meta.codeagentPoolAccount || '' } };
    this._withAuto(card, verdict, { waiting: !!meta.waiting });
    if (card.cause === 'rate' && card.autoAt) {
      if (verdict.tokenRate) card.tokenRate = true;
      this.rate.schedule(card, meta, verdict.retryAt);
    }
    return card;
  }

  // 收到最终失败事件时只看这一个会话，不为限流加轮询。CLI 运行中留给下一次状态更新。
  noteRateFailure(s) {
    if (!s || s.meetingId || s.purpose || s.hiddenFromSidebar || ['suspending', 'dormant', 'closed'].includes(s.status)) return;
    const facts = this.factsOf(s.id) || {};
    if (facts.cliExitedToShell || facts.turnActive) return;
    const verdict = judgeStructured({ ...facts, now: this.now() });
    if (verdict.cause !== 'rate' || !this._queueRate(s, verdict)) return;
    this._saveInterrupted();
    this._emit();
  }
  isRatePending(id) {
    return this.rate.sent.has(id) || [...this.cards.values()].some(c =>
      c.sessionId === id && c.cause === 'rate' && c.autoAt && !this.dismissed.has(c.key));
  }
  // 侧栏只认正在倒计时的卡，不把在跑的试探和暂缓中的卡算成等待。
  rateWaitingIds() {
    const ids = new Set();
    for (const c of this.cards.values()) {
      if (c.source === 'rate' && c.autoAt && !c.holdUntil && !this.dismissed.has(c.key)) ids.add(c.sessionId);
    }
    return ids;
  }
  _queueRate(s, verdict) {
    const since = verdict.since;
    const previous = this.rate.sent.get(s.id);
    if (previous && since <= previous.at) return false;
    if (claims.peekClaim(this.dataDir, s.id, 'stall-' + since)) return false;
    for (const c of this.cards.values()) {
      if (c.sessionId !== s.id) continue;
      if (c.since >= since) return false;
      const facts = this.factsOf(s.id) || {};
      if (c.cause === 'rate' && !previous && !(facts.userInputAt > c.since || facts.turnStartedAt > c.since)) return false;
      this.cards.delete(c.key);
    }
    // 新一轮已经以限流结束，自己上一轮的 3 分钟短租约不能挡住 2 分钟后的重试。
    // 仅归还匹配的租约，原中断的永久认领仍保留，送达不明时也不重发。
    if (previous?.token) claims.releaseSession(this.dataDir, s.id, previous.token);
    const card = this._card(s, { verdict, lastAt: since });
    this.cards.set(card.key, card);
    this.pendingStall.delete(s.id);
    return true;
  }
  completeRate(id, at) {
    const row = this.rate.sent.get(id);
    if (!this.rate.complete(id, at)) return;
    if (row.token) claims.releaseSession(this.dataDir, id, row.token);
    this._saveInterrupted();
    this._emit();
  }
  noteOtherFailure(id, at, kind, message) {
    let changed = false;
    const probe = this.rate.sent.get(id);
    for (const c of this.cards.values()) {
      if (c.sessionId === id && c.cause === 'rate' && at >= c.since) {
        this.cards.delete(c.key);
        changed = true;
      }
    }
    if (probe && probe.at <= at) {
      this.rate.sent.delete(id);
      if (probe.token) claims.releaseSession(this.dataDir, id, probe.token);
      changed = true;
      if (kind === 'quota') {
        // 试探碰到明确额度墙，终止原退避；仅服务端给出恢复时间才转入原额度计划。
        const session = this.listSessions().find(s => s?.id === id);
        if (session) {
          const reason = '额度受限，已停止限流重试，请核对额度和恢复时间';
          const verdict = { cause: 'quota', label: LABEL.quota, stalled: true, structured: true,
            action: 'quota', evidence: reason, ...faultFields(message, 'quota', at) };
          const card = this._card(session, { source: 'rate', interruption: 'stall-' + at, verdict, lastAt: at, reason });
          this.cards.set(card.key, card);
          if (!card.autoAt) {
            try { this.rate.onStop(id, reason); } catch { /* 负责人提醒不能影响撤销计划 */ }
          }
        }
      }
    }
    if (changed) { this._saveInterrupted(); this._emit(); }
  }

  // 非 Claude 后端的卡还算不算数：之后又开工 / 答完、用户接手了就撤（不读记录）。
  _structuredResolved(card, facts = {}) {
    const after = Math.max(Number(facts.turnStartedAt) || 0, Number(facts.turnCompletedAt) || 0, Number(facts.userInputAt) || 0);
    return after > Math.max(Number(card.since) || 0, Number(card.createdAt) || 0);
  }

  // 每分钟：写心跳；对活着的会话判停（低开销模式下只写心跳）；断了的卡在出现新回合后自动撤掉。
  // 休眠原因来自会话退出事件。仅保护当时挂着的卡，重启或重新打开不沿用旧标记。
  noteAutoSuspended(id) {
    for (const card of this.cards.values()) if (card.sessionId === id && card.autoAt) this.autoSuspended.add(card);
  }
  tick() {
    this.writeHeartbeat();
    let changed = false;
    const sessions = this.listSessions().filter(Boolean);
    const byId = new Map(sessions.map(s => [s.id, s]));
    for (const [id, row] of this.rate.sent) {
      const f = this.factsOf(id) || {};
      if (f.intent || f.userInputAt > row.at || (this.now() >= row.start + WINDOW && !f.turnActive && !(f.lastFailure?.at > row.at))) {
        this.rate.sent.delete(id);
        changed = true;
      } else {
        // 工具调用或模型正文已实际出现也证明恢复；单纯开工或写入终端还不够。
        let progressAt = f.turnCompletedAt;
        if (f.turnActive && f.turnStartedAt >= row.at) {
          if (f.modelProgress) progressAt = this.now();
          else if (isClaudeFamily(baseKind(byId.get(id)?.kind))) {
            let state;
            try { state = readState(byId.get(id), this.fs, this.dataDir); } catch { /* 等下次进展 */ }
            if (state?.lastAt >= row.at && ['tool-pending', 'partial-reply'].includes(state.lastKind)) progressAt = state.lastAt;
          }
        }
        if (this.rate.complete(id, progressAt)) {
          if (row.token) claims.releaseSession(this.dataDir, id, row.token);
          changed = true;
        }
      }
    }
    for (const card of [...this.cards.values()]) {
      const s = byId.get(card.sessionId);
      if (card.cause === 'rate') {
        const f = this.factsOf(card.sessionId) || {};
        if (this._structuredResolved(card, f) || f.closed || f.intent) {
          this.cards.delete(card.key);
          changed = true;
        } else if (this.rate.expired(card)) changed = true;
        continue;
      }
      if ((!s || s.status === 'dormant') && card.source === 'stall') {
        if (!card.autoAt || !this.autoSuspended.has(card)) { this.cards.delete(card.key); changed = true; continue; }
      } else if (s && s.status === 'suspending') continue;
      else if (s) this.autoSuspended.delete(card);
      if (card.structured) {
        let facts = {};
        try { facts = this.factsOf(card.sessionId) || {}; } catch { facts = {}; }
        if (this._structuredResolved(card, facts)) { this.cards.delete(card.key); this.pendingStall.delete(card.sessionId); changed = true; }
        continue;
      }
      let state = null;
      try { state = readState({ ...card.meta, ...(s || {}), kind: (s && s.kind) || card.kind }, this.fs, this.dataDir); } catch { state = null; }
      if (state && state.lastAt != null && state.lastAt > card.since) { this.cards.delete(card.key); this.pendingStall.delete(card.sessionId); changed = true; }
    }
    // 周期巡逻判停只在 enabled 时做（低开销模式下停，负责人 12-12 #604 定）；Hub 退出时断了的卡照出（启动时一次，事件触发）。
    const patrol = this.enabled();
    for (const s of patrol ? sessions : []) {
      const structured = !isClaudeFamily(baseKind(s.kind));
      if (s.status === 'dormant' || s.status === 'suspending' || s.meetingId || s.purpose || s.hiddenFromSidebar) { this.pendingStall.delete(s.id); continue; }
      if ([...this.cards.values()].some(c => c.sessionId === s.id && (c.source === 'hub' || c.source === 'rate'))) continue;
      const facts = { ...(this.factsOf(s.id) || {}) };
      // 正在干活、进程活着：不读记录（减负）；CLI 已退回终端：交给错误提示的「重启并重发」，同一会话只出一种提示。
      if ((facts.turnActive && facts.processAlive !== false) || facts.cliExitedToShell) { changed = this._dropStall(s.id) || changed; continue; }
      let state = null, verdict;
      if (structured || facts.lastFailure) verdict = judgeStructured({ ...facts, now: this.now(), kind: baseKind(s.kind) });
      if (!structured && verdict?.cause !== 'rate') {
        try { state = readState(s, this.fs, this.dataDir); } catch { state = null; }
        verdict = state ? judgeStall(state, { ...facts, now: this.now(), kind: baseKind(s.kind) }) : { stalled: false };
      }
      this._maybeResetAutoCount(s.id, verdict, facts, structured);
      if (verdict.cause === 'rate') { changed = this._queueRate(s, verdict) || changed; continue; }
      if (!verdict.stalled) { changed = this._dropStall(s.id) || changed; continue; }
      const since = structured ? verdict.since : state.lastAt;
      const interruption = `stall-${since}`;
      const key = `${s.id}|${interruption}`;
      if (this.cards.has(key)) continue;
      // 这次停顿已经被续过（认领还在）：记录还没落下新消息前别重建卡（审查 r1 P1-5，否则侧栏挂幽灵「将自动续跑」）。
      if (claims.peekClaim(this.dataDir, s.id, interruption)) continue;
      if (this.pendingStall.get(s.id) !== since) { this.pendingStall.set(s.id, since); changed = this._dropStall(s.id, true) || changed; continue; }
      this.cards.set(key, this._card(s, { source: 'stall', interruption, verdict, lastAt: since, step: structured ? verdict.label : stepOf(state, verdict), reason: `疑似停住：${verdict.label}，停了 ${verdict.idleText}` }));
      changed = true;
    }
    if (!patrol) {
      for (const card of [...this.cards.values()]) if (card.source === 'stall') { this.cards.delete(card.key); changed = true; }
      this.pendingStall.clear();
    }
    // 等待期间不挂长定时器，沿用每分钟巡检。到点再给完整的 60 秒撤销窗口。
    for (const c of this.cards.values()) {
      if (!c.autoAt || !c.holdUntil || this.now() < c.holdUntil || byId.get(c.sessionId)?.status === 'suspending') continue;
      delete c.holdUntil;
      if (c.resetAt && !this._quotaAvailable(c.sessionId, c.resetAt)) {
        changed = this._stripAuto(c, 'quota', '已由额度续跑处理') || changed;
        continue;
      }
      if (c.resetAt) c.action = 'remind';
      c.autoAt = this.now() + AUTO_DELAY_MS;
      changed = true;
    }
    if (changed) { this._saveInterrupted(); this._emit(); }
  }
  _dropStall(sessionId, keepPending = false) {
    if (!keepPending) this.pendingStall.delete(sessionId);
    let changed = false;
    for (const card of [...this.cards.values()]) if (card.sessionId === sessionId && card.source === 'stall') { this.cards.delete(card.key); changed = true; }
    return changed;
  }

  list() {
    return [...this.cards.values()].filter(c => !this.dismissed.has(c.key))
      .map(({ meta, rateGroup, ...card }) => {
        if (card.holdUntil) delete card.autoAt;
        const by = claims.peekClaim(this.dataDir, card.sessionId, card.interruption)?.owner || null;
        return { ...card, claimedBy: by, claimedLabel: by ? claims.ownerLabel(by) : '' };
      })
      .sort((a, b) => (a.source === b.source ? 0 : a.source === 'hub' ? -1 : 1) || (b.since || 0) - (a.since || 0));
  }
  _emit() { try { this.onChange(this.list()); } catch { /* 只影响界面刷新 */ } }

  dismiss(key) {
    if (!this.cards.has(key)) return { ok: false, message: '这条提醒已经没了' };
    if (this.cards.get(key).cause === 'rate') this._stripAuto(this.cards.get(key), 'cancelled', '已取消这次自动续跑');
    this.dismissed.add(key); this._saveInterrupted(); this._emit();
    return { ok: true };
  }

  // 点「续跑」第一步：现读重判（期间开出了新回合就不续）→ 按中断认领 → 取会话短租约。返回续跑语和提交编号。
  // auto：界面倒计时到点发起的自动续跑——再核一遍「卡还在倒计时、开关都开着、没到连续上限、用户没在这期间操作或留草稿」，
  // draftPending 由界面带来（在屏输入框和本地存的草稿），主进程再查草稿库（draftOf）。
  // immediate：用户点了「现在续」（显式确认），不等倒计时（审查 r1 P0-1），其余核验照做、照样记次数。
  prepare(key, { auto = false, draftPending = false, immediate = false } = {}) {
    const card = this.cards.get(key);
    if (!card) return { ok: false, code: 'gone', message: '这条提醒已经没了' };
    if (card.cause === 'rate' && this.factsOf(card.sessionId)?.queuedResume) {
      this.cancelSessionAuto(card.sessionId, 'queued', '同一句续跑消息已经在等待执行');
      return { ok: false, code: 'queued', message: '同一句续跑消息已经在等待执行，不重复发送' };
    }
    const s = this.listSessions().find(x => x && x.id === card.sessionId) || null;
    if (card.structured) {
      let facts = {};
      try { facts = this.factsOf(card.sessionId) || {}; } catch { facts = {}; }
      if (this._structuredResolved(card, facts)) {
        this.cards.delete(key); this._saveInterrupted(); this._emit();
        return { ok: false, code: 'resolved', message: '会话已经接着干了，不用续' };
      }
    } else {
      let state = null;
      try { state = readState({ ...card.meta, ...(s || {}), kind: (s && s.kind) || card.kind }, this.fs, this.dataDir); } catch { state = null; }
      if (state && state.lastAt != null && state.lastAt > card.since) {
        this.cards.delete(key); this._saveInterrupted(); this._emit();
        return { ok: false, code: 'resolved', message: '会话已经接着干了，不用续' };
      }
    }
    if (card.action === 'login') return { ok: false, code: 'login', message: '停在登录失效上，先重新登录再发「继续」' };
    if (card.autoAt && card.resetAt && !this._quotaAvailable(card.sessionId, card.resetAt)) {
      this._stripAuto(card, 'quota', '已由额度续跑处理');
      card.action = 'quota';
      this._saveInterrupted(); this._emit();
    }
    if ((card.action === 'quota' && (!card.resetAt || auto)) || (card.resetAt && (this.now() < card.resetAt || !this._quotaAvailable(card.sessionId, card.resetAt)))) return { ok: false, code: 'quota', message: '停在额度用尽上，等额度恢复或换号后再发「继续」' };
    if (auto) {
      const stop = (code, reason) => {
        delete card.autoAt; card.autoOffReason = reason; card.autoOffCode = code;
        this._saveInterrupted(); this._emit();
        return { ok: false, code, message: `没有自动续跑：${reason}` };
      };
      if (card.holdUntil || (card.faultSig && this.paused[card.faultSig] > this.now()))
        return { ok: false, code: 'early', message: '倒计时还没到' };
      if (!card.autoAt) return { ok: false, code: card.autoOffCode || 'not-auto', message: card.autoOffReason || '这张卡不自动续跑' };
      if (!immediate && card.autoAt > this.now() + (card.cause === 'rate' ? 0 : 1000)) {
        if (card.cause === 'rate') this._emit();
        return { ok: false, code: 'early', message: '倒计时还没到' };
      }
      if (!this.autoEnabled()) return stop('global-off', '设置里关了自动续跑');
      if (this.autoOff.has(card.sessionId)) return stop('session-off', '这个会话关了自动续跑');
      if (card.cause !== 'rate' && this._autoCount(card.sessionId) >= MAX_AUTO_IN_A_ROW) return stop('max', `已连续自动续了 ${MAX_AUTO_IN_A_ROW} 次还没接上，改为提醒`);
      let stored = '';
      try { stored = String(this.draftOf(card.sessionId) || '').trim(); } catch { stored = ''; }
      if (draftPending || stored) return stop('draft', '输入框里有没发出去的内容');
      let facts = {};
      try { facts = this.factsOf(card.sessionId) || {}; } catch { facts = {}; }
      if (facts.suspending || s?.status === 'suspending') {
        // 等休眠结果决定是否保留。主动休眠会撤卡，自动休眠后由巡检重开完整倒计时。
        card.holdUntil = this.now();
        this._saveInterrupted(); this._emit();
        return { ok: false, code: 'suspending', message: '会话正在休眠，暂缓续跑' };
      }
      if (facts.closed) return stop('closed', '会话已关闭');
      if (facts.intent) return stop('user-stop', '你按了停止');
      if (facts.cliExitedToShell) return stop('cli-exited', '命令行已退回系统终端，请用错误提示上的「重启并重发」');
      if (facts.compacting) return stop('compacting', '正在压缩上下文，压缩完会自己接着做');
      if (Number(facts.userInputAt) > Number(card.createdAt)) return stop('user-active', '倒计时期间你在这个会话里操作过');
      if (facts.needsInput) return stop('needs-input', '会话在等授权或选择');
      if (facts.turnActive && facts.processAlive !== false) {
        this.cards.delete(key); this._saveInterrupted(); this._emit();
        return { ok: false, code: 'resolved', message: '会话已经接着干了，不用续' };
      }
      if (card.cause === 'rate') {
        if (this.rate.expired(card)) return stop(card.autoOffCode, card.autoOffReason);
        if (!immediate && this.rate.deferIfBusy(card)) {
          this._saveInterrupted(); this._emit();
          return { ok: false, code: 'early', message: '另一个会话正在确认限流是否解除' };
        }
      }
      const claim = claims.claimResume(this.dataDir, card.sessionId, card.interruption, OWNER, { now: this.now() });
      if (!claim.ok) return stop('claimed', `这次中断已由${claims.ownerLabel(claim.by)}处理，不重复续`);
      const lease = claims.claimSession(this.dataDir, card.sessionId, OWNER, { now: this.now(), note: card.interruption });
      if (!lease.ok) {
        claims.releaseClaim(this.dataDir, card.sessionId, card.interruption, OWNER);
        return stop('busy', `${claims.ownerLabel(lease.by)}正在给这个会话发消息`);
      }
      // 记下自动续跑自己写进会话的时间窗：终端会话发「继续」会刷新输入时刻，这段里的不算用户操作。
      this.ownSends.set(card.sessionId, { from: this.now(), to: 0 });
      if (card.cause === 'rate') {
        this.rate.begin(card, lease.token, this.pid);
        this._saveInterrupted();
      }
      return { ok: true, sessionId: card.sessionId, token: lease.token, text: patrolResumeText(card.label),
        clientSubmissionId: `resume:${card.interruption}:${card.sessionId}` };
    }
    const claim = claims.claimResume(this.dataDir, card.sessionId, card.interruption, OWNER, { now: this.now() });
    if (!claim.ok) return { ok: false, code: 'claimed', by: claim.by, message: `这次中断已由${claims.ownerLabel(claim.by)}处理，不重复续` };
    const lease = claims.claimSession(this.dataDir, card.sessionId, OWNER, { now: this.now(), note: card.interruption });
    if (!lease.ok) {
      claims.releaseClaim(this.dataDir, card.sessionId, card.interruption, OWNER);
      return { ok: false, code: 'busy', by: lease.by, message: `${claims.ownerLabel(lease.by)}正在给这个会话发消息，稍后再点` };
    }
    return { ok: true, sessionId: card.sessionId, token: lease.token, text: patrolResumeText(card.label),
      clientSubmissionId: `resume:${card.interruption}:${card.sessionId}` };
  }

  // 点「续跑」最后一步：明确没发出去 → 认领和租约都还回去、可以再点；发出去或结果不明 → 卡撤掉，租约等它过期，不重发。
  settle(key, token, result = {}) {
    const card = this.cards.get(key);
    const sessionId = card ? card.sessionId : String(key || '').split('|')[0];
    const interruption = card ? card.interruption : String(key || '').split('|').slice(1).join('|');
    const own = this.ownSends.get(sessionId);
    if (own && !own.to) own.to = this.now();
    if (result && result.notSent) {
      if (this.rate.sent.get(sessionId)?.since === card?.since) this.rate.sent.delete(sessionId);
      claims.releaseClaim(this.dataDir, sessionId, interruption, OWNER);
      claims.releaseSession(this.dataDir, sessionId, token);
      // 自动续跑没发出去：改回只提醒（审查 r1 P0-2），不留过期倒计时被界面每分钟重放；用户可以手点「续跑」再试。
      if (result.auto && card && this._stripAuto(card, 'send-failed', `自动续跑没发出去：${result.message || '原因不明'}`)) { this._saveInterrupted(); this._emit(); }
      return { ok: false, retry: true, message: result.message || '没发出去，可以再点一次' };
    }
    // 自动续跑发出（含送达待确认）：这个会话连续自动续的次数 +1，正常答完一轮后清零（tick 里按 RESET_CODES）。
    if (result && result.auto && card && card.cause !== 'rate') {
      if (card?.resetAt) this.quotaAttempts[sessionId] = card.resetAt;
      this.autoCounts[sessionId] = { n: this._autoCount(sessionId) + 1, at: this.now() };
      this._saveAuto();
    }
    if (card) { this.cards.delete(key); this.pendingStall.delete(sessionId); this._saveInterrupted(); this._emit(); }
    return { ok: true, unconfirmed: !(result && result.ok), ...(result && result.auto ? { auto: true, label: card ? card.label : '' } : {}) };
  }
}

module.exports = { ResumeCandidates, readState, interruptedByHubExit, OWNER };
