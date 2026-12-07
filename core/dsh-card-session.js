'use strict';
// DSH 卡片试点会话：平时走共享的原生 ACP 进程；点「后台」时先释放写入锁，再由现有 DSH 终端驱动接管同一会话。
// 终端里聊过的内容记在终端驱动的事件日志里，回到卡片时从那份日志读回来，卡片历史不缺轮次。
const fs = require('node:fs');
const { AcpSession } = require('./acp-session');
const { HostedAcpClient } = require('./dsh-card-host');
const { readDshCliTranscript } = require('./dsh-cli-session');
const { dshStopStatus, dshFailureText } = require('./dsh-turn-outcome');

const RECOVER_DELAY_MS = 1200;
const RECOVER_WINDOW_MS = 5 * 60_000;
const RECOVER_MAX = 3;
const CANCEL_SETTLE_MS = 15_000;

class DshCardSession extends AcpSession {
  constructor(options) {
    super(options);
    this.host = options.host;
    this.importedCards = [];
    this.failures = [];
    // 释放走严格路径（closeStrict）。默认 false，旧卡片接力不变。
    this.managedByChannel = options.managedByChannel === true;
    this.options.clientFactory = () => {
      const client = new HostedAcpClient(this.host, { strict: this.managedByChannel });
      if (this.managedByChannel) {
        client.on('close-failed', event => this.emit('close-failed', event));
        client.on('stream', row => this.liveStream(client, row));
        client.on('disconnect', error => { if (this.client === client && !this.closed) this.emit('host-lost', { error }); });
      } else client.on('disconnect', error => { if (!client.released) setTimeout(() => this.recover(client, error), 0); });
      return client;
    };
  }

  // 卡片逐字实况（结构化宿主的增量帧旁路）：DSH ACP 每条消息只在写完后推 1 个整段 chunk（黄区 3 次里 3 次），
  // 回合中先按增量帧显示临时文本；整段 chunk 到达即删掉临时项、以它为准。临时项不落盘，只发 items 刷新。
  liveStream(client, row) {
    if (this.client !== client || !this.active || this.closed || row.sessionId !== this.threadId) return;
    const frame = row.frame || {};
    const key = frame.attemptId;
    if (!key) return;
    const turnId = this.active.turnId;
    if (this.live?.turnId !== turnId) this.live = { turnId, attempts: new Map(), committedAt: 0 };
    const live = this.live;
    if (frame.type === 'start') {
      // 帧文件有读取延迟：开始时间早于上一次整段落定的，属于已落定的那条，不再显示。
      if (Number(row.at) && Number(row.at) <= live.committedAt) return;
      live.attempts.set(key, { at: Date.now(), text: '', thinking: '' });
      return;
    }
    if (frame.type === 'end') return;
    const attempt = live.attempts.get(key);
    const chunk = frame.chunk;
    if (!attempt || !chunk || !['text-delta', 'reasoning-delta'].includes(chunk.type)) return;
    const thinking = chunk.type === 'reasoning-delta';
    attempt[thinking ? 'thinking' : 'text'] += chunk.text || '';
    const id = `${turnId}:live:${thinking ? 'thought' : 'message'}:${key}`;
    const item = this.items.get(id) || { id, type: thinking ? 'reasoning' : 'agentMessage', text: '', live: true, hubStartedAt: attempt.at };
    item.text = attempt[thinking ? 'thinking' : 'text'];
    if (thinking) item.summary = [item.text];
    this.items.set(id, item);
    this.contentRevision++;
    this.emit('items');
  }

  dropLive(kind) {
    if (!this.active) return;
    if (this.live?.turnId !== this.active.turnId) this.live = { turnId: this.active.turnId, attempts: new Map(), committedAt: 0 };
    const live = this.live;
    let dropped = false;
    for (const [id, item] of this.items) {
      if (item.live && (!kind || id.includes(`:live:${kind}:`))) { this.items.delete(id); dropped = true; }
    }
    if (kind === 'message' || !kind) { live.committedAt = Date.now(); live.attempts.clear(); }
    if (dropped) { this.contentRevision++; this.emit('items'); }
  }

  notification(message) {
    const kind = message?.method === 'session/update' && message.params?.sessionId === this.threadId ? message.params.update?.sessionUpdate : null;
    if (this.managedByChannel && kind === 'agent_thought_chunk') this.dropLive('thought');
    if (this.managedByChannel && kind === 'agent_message_chunk') this.dropLive('message');
    return super.notification(message);
  }

  // 写到单步输出上限（max_tokens）算完成；失败时把 DSH 原文换成一行人话（core/dsh-turn-outcome.js）。
  finish(active, status, error, nativeResult) {
    if (this.live) { for (const [id, item] of this.items) if (item.live) this.items.delete(id); this.live = null; }
    const stop = nativeResult && nativeResult.stopReason;
    if (stop) status = dshStopStatus(stop);
    if (status === 'failed') error = dshFailureText(stop === 'refusal' ? 'refusal' : error);
    else if (status === 'completed') error = null;
    return super.finish(active, status, error, nativeResult);
  }

  loadHistory() {
    super.loadHistory();
    const file = this.options.terminalLog;
    if (!file) return;
    let stat;
    try { stat = fs.statSync(file); } catch { return; }
    try { this.importedCards = readDshCliTranscript(file); }
    catch (error) {
      // 读不出终端日志时不隐藏任何旧卡片轮次（coveredBefore 保持未设），并告诉状态行历史可能缺终端里的几轮。
      this.importedCards = [];
      this.coveredBefore = undefined;
      this.backstage.note(this.label, '终端历史读取失败：' + error.message);
      if (this.managedByChannel) this.emit('history-degraded', { reason: 'terminal-log-unreadable', message: error.message });
      return;
    }
    if (!this.importedCards.length) return;
    // 终端日志开头回放了整段原生会话，这份日志之前的卡片轮次已经包含在里面；只在显示时隐藏，存档不删。
    this.coveredBefore = stat.mtimeMs;
  }

  withVisibleHistory(read) {
    if (!this.coveredBefore) return read();
    const all = this.history;
    this.history = new Map([...all].filter(([, turn]) => turn.status === 'inProgress' || !(Number(turn.hubStartedAt) <= this.coveredBefore)));
    try { return read(); }
    finally { this.history = all; }
  }

  readTranscript(options = {}) {
    const imported = this.importedCards;
    const live = request => this.withVisibleHistory(() => super.readTranscript(request));
    if (!imported.length || options.limit === 0) return live(options);
    if (options.turnId) {
      const hit = imported.filter(card => card.providerTurnId === options.turnId);
      return hit.length ? hit : live(options);
    }
    if (options.latestTurn) {
      const latest = live(options);
      if (latest.length) return latest;
      const last = imported.at(-1)?.providerTurnId;
      return imported.filter(card => card.providerTurnId === last);
    }
    const cards = [...imported, ...live({ ...options, limit: undefined })];
    if (!Number.isFinite(options.limit)) return cards;
    return options.fromTail === false ? cards.slice(0, options.limit) : cards.slice(-options.limit);
  }

  readToolResult(request) {
    try { return super.readToolResult(request); }
    catch (error) {
      for (const card of this.importedCards) {
        const tool = card.toolCalls?.find(item => item.id === request.itemId);
        if (tool) return typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result ?? '', null, 2);
      }
      throw error;
    }
  }

  // 模型跟共享进程走，试点期间不在卡片里切换；思考强度和权限模式走原生配置。
  async configure(request = {}, starting = false) {
    const { model, ...rest } = request;
    if (model && model !== this.options.model) throw new Error('卡片方式暂不支持中途切换模型，请点「后台」在真实终端里切换');
    if (model) this.currentModel = model;
    if (rest.effort || rest.configId) {
      if (rest.effort && !this.configOptions?.some(o => o.category === 'thought_level')) {
        if (!starting) throw new Error('当前模型不支持调整思考强度');
        return { ok: true, modelId: this.currentModel, displayName: this.currentModel, effort: null, appliesOn: 'next-turn' };
      }
      return super.configure(rest, starting);
    }
    if (!this.bootstrapping) this.emit('bound', { threadId: this.threadId, model: this.currentModel, configOptions: this.configOptions });
    return { ok: true, modelId: this.currentModel, displayName: this.currentModel, effort: this.currentEffort || null, appliesOn: 'next-turn' };
  }

  async fork() { throw new Error('卡片方式暂不支持分支，请先点「后台」切到真实终端再创建分支'); }

  async reconnect() {
    await this.client?.release?.();
    return super.reconnect();
  }

  // 结构化 → 终端：严格释放写入锁（设计 v2.1 R2）。
  // 回合在跑先 session/cancel 并有界等回合收尾；等不到回 DSH_TURN_UNSETTLED（resultUnknown），不发 close。
  // close 成功返回 { sourceConfirmedStopped: true }；失败 / 超时 reject，原绑定保持，卡片继续收事件。
  async closeStrict({ cancelSettleMs = CANCEL_SETTLE_MS, closeTimeoutMs } = {}) {
    if (!this.managedByChannel) throw new Error('closeStrict 只用于结构化主通道下的会话');
    const client = this.client;
    if (!client) return { sourceConfirmedStopped: true, noClient: true };
    let cancelled = false;
    if (this.active) {
      cancelled = true;
      try { await this.interrupt(); }
      catch (error) { if (this.active) throw Object.assign(new Error('停止当前回合失败：' + error.message), { code: 'DSH_CANCEL_FAILED', resultUnknown: true }); }
      if (!(await this.waitTurnSettled(cancelSettleMs))) {
        throw Object.assign(new Error(`已请求停止，${Math.round(cancelSettleMs / 1000)} 秒内回合没有收尾，结果未知`), { code: 'DSH_TURN_UNSETTLED', resultUnknown: true });
      }
    }
    if (this.client !== client) throw Object.assign(new Error('DSH 连接在释放途中已变化'), { code: 'DSH_CLIENT_CHANGED', resultUnknown: true });
    const result = await client.releaseStrict(closeTimeoutMs ? { timeoutMs: closeTimeoutMs } : undefined);
    return { sourceConfirmedStopped: true, cancelled, ...result };
  }

  waitTurnSettled(timeoutMs) {
    if (!this.active) return Promise.resolve(true);
    return new Promise(resolve => {
      const check = () => { if (!this.active || this.closed) { cleanup(); resolve(!this.active); } };
      const timer = setTimeout(() => { cleanup(); resolve(!this.active); }, timeoutMs);
      const poll = setInterval(check, 100);
      const cleanup = () => { clearTimeout(timer); clearInterval(poll); this.off('state', check); };
      this.on('state', check);
    });
  }

  async recover(client, error) {
    if (this.managedByChannel) return;
    if (this.closed || this.killing || this.client !== client || this.recovering || this.fellBack) return;
    this.recovering = true;
    const fallBack = reason => {
      if (this.fellBack) return;
      this.fellBack = true;
      this.emit('card-fallback', { reason });
    };
    const now = Date.now();
    this.failures = [...this.failures.filter(at => now - at < RECOVER_WINDOW_MS), now];
    if (this.failures.length > RECOVER_MAX) {
      this.recovering = false;
      fallBack(error.message);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, RECOVER_DELAY_MS));
    if (this.closed || this.killing || this.client !== client) { this.recovering = false; return; }
    try {
      const interrupted = [...this.history.values()].filter(turn => turn.status === 'inProgress');
      for (const turn of interrupted) {
        this.history.set(turn.id, { ...turn, status: 'interrupted', hubCompletedAt: Date.now(), error: 'DSH 进程中断，这一轮没有跑完' });
      }
      const submission = this.runtime.submission;
      if (submission?.status === 'unknown') this.runtime = { ...this.runtime, submission: { ...submission, status: 'reviewed' } };
      this.active = null;
      await this.reconnect();
      this.emit('action-error', interrupted.length
        ? 'DSH 进程刚才中断，已自动恢复。上一轮没有跑完，没有自动重发，请看结果后决定是否再发一次。'
        : 'DSH 进程刚才中断，已自动恢复，上下文完整。');
    } catch (recoverError) {
      if (!this.closed && this.runtime.connection !== 'connected') fallBack(recoverError.message);
    } finally { this.recovering = false; }
  }

  // 宿主 PID 合同：本会话的 pid 是共享 ACP 宿主，只做归属核对，永不按进程树结束（core/session-channel-wiring channelPids）。
  get sharedHostPid() { return this.host?.pid || null; }

  // 先把写入锁放开再报告退出，紧接着启动的真实终端才不会被拒绝。
  kill() {
    if (this.closed || this.killing) return;
    this.killing = true;
    const finish = () => {
      try { super.kill(); }
      finally { this.host.release(); }
    };
    const release = this.client?.release?.();
    if (!release) { finish(); return; }
    Promise.resolve(release).catch(() => {}).finally(finish);
  }
}

module.exports = { DshCardSession };
