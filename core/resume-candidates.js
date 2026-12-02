'use strict';
//
// 两类候选，同一会话同一时刻只出一张卡：
//   断了的：上一个 Hub 退出时（一键更新、崩溃、关机、手动重启）这个会话开着，记录停在半路或挂着后台命令。
//           线索是本服务每分钟写的 <数据目录>/auto-resume/live-<进程号>.json（正常退出也不删，下一个 Hub 读完才删）。
//           中断标识 hub-<旧 Hub 进程号>，与手动「重启 Hub」续作（core/hub-restart.js）认领同一个键，只会续一次。
//   停住的：有进程、空闲超过判停线的会话（core/auto-resume/patrol-judge.js），隔一轮再判一次还停着才出卡。
// 群聊成员不进清单（由群聊、小队自己的续作处理）；CLI 已退回终端的会话不进清单（错误提示上的「重启并重发」负责）。
// 续跑本身由界面发起：prepare 现读重判并认领 → 界面唤醒、经 session:send-prompt 提交闭环发出 → settle 按结果收尾。
const fs = require('node:fs');
const path = require('node:path');
const { summarize, readTailEntries } = require('./auto-resume/transcript-state');
const { judgeStall } = require('./auto-resume/patrol-judge');
const { patrolResumeText } = require('./auto-resume/decide');
const claims = require('./auto-resume/claims');
const { countPendingBackground } = require('./background-tasks-pending');
const { locateTranscript } = require('./unfinished-turn');
const { isClaudeFamily } = require('./ai-kinds');

const LIVE_PREFIX = 'live-';
const DAY = 24 * 3600_000;
const OWNER = 'user-button';

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const baseKind = kind => String(kind || '').replace(/-resume$/, '');

function readState(meta, fsModule = fs) {
  const file = locateTranscript(meta, fsModule);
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
function interruptedByHubExit(state, hub = {}) {
  if (!state || state.lastKind !== 'interrupted' || state.lastAt == null) return false;
  const since = Number(hub.quitStartedAt) || Number(hub.writtenAt) || 0;
  return since > 0 && state.lastAt >= since - HUB_EXIT_SLACK_MS;
}

function stepOf(state, verdict) {
  return STEP_TEXT[state && state.lastKind] || (verdict && verdict.label) || '';
}

class ResumeCandidates {
  constructor({ dataDir, pid = process.pid, isAlive = alive, now = Date.now, fsModule = fs,
    listSessions = () => [], factsOf = () => ({}), enabled = () => true, onChange = () => {} } = {}) {
    if (!dataDir) throw new Error('续跑候选缺少数据目录');
    Object.assign(this, { dataDir, pid, isAlive, now, fs: fsModule, listSessions, factsOf, enabled, onChange });
    this.dir = path.join(dataDir, 'auto-resume');
    this.cards = new Map();      // key -> card
    this.pendingStall = new Map(); // sessionId -> since（第一次判停的停顿时刻）
    this.dismissed = new Set();  // key
    this.interruptedFile = path.join(this.dir, 'interrupted.json');
    this._loadInterrupted();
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
      for (const card of Array.isArray(data.cards) ? data.cards : []) if (card && card.key && this.now() - (card.createdAt || 0) < 7 * DAY) this.cards.set(card.key, card);
      for (const key of Array.isArray(data.dismissed) ? data.dismissed : []) this.dismissed.add(key);
    } catch { /* 第一次没有 */ }
  }
  _saveInterrupted() {
    const cards = [...this.cards.values()].filter(c => c.source === 'hub');
    const keep = new Set(cards.map(c => c.key));
    try { this._write(this.interruptedFile, { cards, dismissed: [...this.dismissed].filter(k => keep.has(k)) }); } catch { /* 只影响重启后卡片是否还在 */ }
  }

  // Hub 开始退出（before-quit 第一次）：记下退出时刻，写最后一次心跳，之后不再覆盖。
  // 退出途中 PTY 会被逐个收尾、会话变成休眠或被移出清单，再写会把正在回答的会话从清单里丢掉；
  // 记下的退出时刻用来认出「CLI 在 Hub 退出时自己写下的 [Request interrupted by user]」（Issue #24）。
  markQuitting() {
    if (this.quitStartedAt) return;
    this.quitStartedAt = this.now();
    this.writeHeartbeat({ final: true });
  }

  // 本 Hub 开着哪些会话（只记 Claude 家族、非群聊、非内部会话、没休眠的），下一个 Hub 据此找「断了的」。
  writeHeartbeat({ final = false } = {}) {
    if (this.quitStartedAt && !final) return;
    const sessions = [];
    for (const s of this.listSessions()) {
      if (!s || s.status === 'dormant' || s.meetingId || s.purpose || s.hiddenFromSidebar || !isClaudeFamily(baseKind(s.kind))) continue;
      sessions.push({ id: s.id, kind: s.kind, title: String(s.title || '').slice(0, 60), transcriptPath: s.transcriptPath || '',
        ccSessionId: s.ccSessionId || '', cwd: s.cwd || '', codeagentConfigDir: s.codeagentConfigDir || '', codeagentPoolAccount: s.codeagentPoolAccount || '' });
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
        if (!s || !s.id || planned.has(s.id) || claims.peekClaim(this.dataDir, s.id, interruption)) continue;
        if (this.now() - (Number(data.writtenAt) || 0) > 7 * DAY) continue;
        const card = this._judgeInterrupted(s, interruption, data);
        if (card) { this.cards.set(card.key, card); added++; }
      }
      try { this.fs.rmSync(file, { force: true }); } catch { /* 下次再删 */ }
    }
    if (added) { this._saveInterrupted(); this._emit(); }
    return added;
  }

  _judgeInterrupted(meta, interruption, hub = {}) {
    let state;
    try { state = readState(meta, this.fs); } catch { state = null; }
    if (!state || state.lastAt == null) return null;
    const hubExitInterrupt = interruptedByHubExit(state, hub);
    // 进程确定没了：不等判停线（判停线是给活着的会话防误报的），按停在哪一步直接判。
    const verdict = judgeStall(state, { now: state.lastAt + DAY, kind: baseKind(meta.kind), processAlive: false, interruption: 'hub-restart', hubExitInterrupt });
    if (!verdict.stalled) return null;
    return this._card(meta, { source: 'hub', interruption, verdict, lastAt: state.lastAt, step: hubExitInterrupt ? '回答到一半' : stepOf(state, verdict),
      reason: hubExitInterrupt ? 'Hub 退出时这一轮正在回答，命令行被一起结束（记录里的「用户中断」不是你按的）' : 'Hub 退出时没做完（更新、重启或异常退出）' });
  }

  _card(meta, { source, interruption, verdict, lastAt, reason, step = '' }) {
    return { key: `${meta.id}|${interruption}`, sessionId: meta.id, kind: meta.kind, title: meta.title || '', source, interruption,
      cause: verdict.cause, label: verdict.label, step: step || verdict.label, action: verdict.action, evidence: verdict.evidence, reason,
      since: lastAt, createdAt: this.now(),
      meta: { transcriptPath: meta.transcriptPath || '', ccSessionId: meta.ccSessionId || '', cwd: meta.cwd || '',
        codeagentConfigDir: meta.codeagentConfigDir || '', codeagentPoolAccount: meta.codeagentPoolAccount || '' } };
  }

  // 每分钟：写心跳；对活着的会话判停（低开销模式下只写心跳）；断了的卡在出现新回合后自动撤掉。
  tick() {
    this.writeHeartbeat();
    let changed = false;
    const sessions = this.listSessions().filter(Boolean);
    const byId = new Map(sessions.map(s => [s.id, s]));
    for (const card of [...this.cards.values()]) {
      const s = byId.get(card.sessionId);
      if (!s && card.source === 'stall') { this.cards.delete(card.key); changed = true; continue; }
      let state = null;
      try { state = readState({ ...card.meta, ...(s || {}), kind: (s && s.kind) || card.kind }, this.fs); } catch { state = null; }
      if (state && state.lastAt != null && state.lastAt > card.since) { this.cards.delete(card.key); this.pendingStall.delete(card.sessionId); changed = true; }
    }
    if (this.enabled()) {
      for (const s of sessions) {
        if (s.status === 'dormant' || s.meetingId || s.purpose || s.hiddenFromSidebar || !isClaudeFamily(baseKind(s.kind))) { this.pendingStall.delete(s.id); continue; }
        if ([...this.cards.values()].some(c => c.sessionId === s.id && c.source === 'hub')) continue;
        const facts = { ...(this.factsOf(s.id) || {}) };
        // 正在干活、进程活着：不读记录（减负）；CLI 已退回终端：交给错误提示的「重启并重发」，同一会话只出一种提示。
        if ((facts.turnActive && facts.processAlive !== false) || facts.cliExitedToShell) { changed = this._dropStall(s.id) || changed; continue; }
        let state = null;
        try { state = readState(s, this.fs); } catch { state = null; }
        const verdict = state ? judgeStall(state, { ...facts, now: this.now(), kind: baseKind(s.kind) }) : { stalled: false };
        if (!verdict.stalled) { changed = this._dropStall(s.id) || changed; continue; }
        const interruption = `stall-${state.lastAt}`;
        const key = `${s.id}|${interruption}`;
        if (this.cards.has(key)) continue;
        if (this.pendingStall.get(s.id) !== state.lastAt) { this.pendingStall.set(s.id, state.lastAt); changed = this._dropStall(s.id, true) || changed; continue; }
        this.cards.set(key, this._card(s, { source: 'stall', interruption, verdict, lastAt: state.lastAt, step: stepOf(state, verdict), reason: `疑似停住：${verdict.label}，停了 ${verdict.idleText}` }));
        changed = true;
      }
    } else {
      for (const card of [...this.cards.values()]) if (card.source === 'stall') { this.cards.delete(card.key); changed = true; }
      this.pendingStall.clear();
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
      .map(({ meta, ...card }) => {
        const by = claims.peekClaim(this.dataDir, card.sessionId, card.interruption)?.owner || null;
        return { ...card, claimedBy: by, claimedLabel: by ? claims.ownerLabel(by) : '' };
      })
      .sort((a, b) => (a.source === b.source ? 0 : a.source === 'hub' ? -1 : 1) || (b.since || 0) - (a.since || 0));
  }
  _emit() { try { this.onChange(this.list()); } catch { /* 只影响界面刷新 */ } }

  dismiss(key) {
    if (!this.cards.has(key)) return { ok: false, message: '这条提醒已经没了' };
    this.dismissed.add(key); this._saveInterrupted(); this._emit();
    return { ok: true };
  }

  // 点「续跑」第一步：现读重判（期间开出了新回合就不续）→ 按中断认领 → 取会话短租约。返回续跑语和提交编号。
  prepare(key) {
    const card = this.cards.get(key);
    if (!card) return { ok: false, code: 'gone', message: '这条提醒已经没了' };
    const s = this.listSessions().find(x => x && x.id === card.sessionId) || null;
    let state = null;
    try { state = readState({ ...card.meta, ...(s || {}), kind: (s && s.kind) || card.kind }, this.fs); } catch { state = null; }
    if (state && state.lastAt != null && state.lastAt > card.since) {
      this.cards.delete(key); this._saveInterrupted(); this._emit();
      return { ok: false, code: 'resolved', message: '会话已经接着干了，不用续' };
    }
    if (card.action === 'login') return { ok: false, code: 'login', message: '停在登录失效上，先重新登录再发「继续」' };
    if (card.action === 'quota') return { ok: false, code: 'quota', message: '停在额度用尽上，等额度恢复或换号后再发「继续」' };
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
    if (result && result.notSent) {
      claims.releaseClaim(this.dataDir, sessionId, interruption, OWNER);
      claims.releaseSession(this.dataDir, sessionId, token);
      return { ok: false, retry: true, message: result.message || '没发出去，可以再点一次' };
    }
    if (card) { this.cards.delete(key); this.pendingStall.delete(sessionId); this._saveInterrupted(); this._emit(); }
    return { ok: true, unconfirmed: !(result && result.ok) };
  }
}

module.exports = { ResumeCandidates, readState, interruptedByHubExit, OWNER };
