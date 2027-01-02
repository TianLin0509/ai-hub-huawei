'use strict';
// DSH 卡片试点会话：平时走共享的原生 ACP 进程；点「后台」时先释放写入锁，再由现有 DSH 终端驱动接管同一会话。
// 终端里聊过的内容记在终端驱动的事件日志里，回到卡片时从那份日志读回来，卡片历史不缺轮次。
const fs = require('node:fs');
const { AcpSession, dshModelOf } = require('./acp-session');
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
    this.liveTap = this.managedByChannel || options.liveTap === true;
    this.options.clientFactory = () => {
      if (this.runtime?.dshGoal) this.runtime={...this.runtime,dshGoal:null};
      const client = new HostedAcpClient(this.host, { strict: this.managedByChannel,
        createSessionTools: this.options.createSessionTools, permissionPolicy: this.options.permissionPolicy });
      const probe = this.options.probeSessionTools;
      const notify = (message, kind) => {
        if (this.client !== client || this.toolWarning === message) return;
        if (this.toolWarning) this.emit('action-error-cleared',this.toolWarning);
        this.toolWarning = message;
        if (message) this.emit('action-error',message,kind);
      };
      if (probe) {
        probe.notify = notify;
        queueMicrotask(()=>notify(probe.warning || '',probe.warningKind));
      }
      client.on('dsh-goal', goal=>{
        if (this.client!==client || this.closed) return;
        if (goal) this.acknowledge({preserveUnknown:true});
        this.runtime={...this.runtime,dshGoal:goal,revision:this.runtime.revision+1};
        this.emit('state',this.runtime);
      });
      client.on('dsh-rate-limit', ({seconds,waiting}) => {
        if (this.client!==client || !this.active || this.closed || this.active.cancelling) return;
        if (!Number.isSafeInteger(seconds) || seconds<0) return;
        if (!waiting && seconds>60) {
          this.active.rateLimitSeconds=seconds;
          return;
        }
        // A wait is runtime status. Transcript items also feed group history.
        const active=this.active;
        if (waiting && !active.accepted) this.acknowledge({preserveUnknown:true});
        if (this.active!==active || active.cancelling) return;
        const dshRateLimit=waiting ? {turnId:active.turnId,seconds} : null;
        this.runtime={...this.runtime,dshRateLimit,revision:this.runtime.revision+1};
        this.emit('state',this.runtime);
      });
      client.on('dsh-steer', message => {
        if (this.client !== client || !this.active || this.closed) return;
        try { this.steerEvent(message); }
        catch (error) { this.emit('action-error', '插话状态保存失败：' + error.message); }
      });
      client.on('tools-unavailable',()=>{
        if (this.client !== client) return;
        this.options.createSessionTools = null;
        notify(probe ? 'DSH 工具入口暂不可用，发送下一条消息时自动重试。' : 'DSH 工具入口暂不可用，请重新连接后重试。');
      });
      client.on('tool-approval-expired',requestId=>{
        if(this.client===client && this.runtime.requests?.some(r=>r.id===requestId))
          this.apply({type:'resolved',threadId:this.threadId,requestId});
      });
      if (!this.managedByChannel && this.liveTap) client.on('stream', row => this.liveStream(client, row));
      if (this.managedByChannel) {
        client.on('close-failed', event => this.emit('close-failed', event));
        client.on('stream', row => this.liveStream(client, row));
        client.on('disconnect', error => { if (this.client === client && !this.closed && !this.host.launch?.dshFallback) this.emit('host-lost', { error }); });
      } else client.on('disconnect', error => {
        // 新版首次接回失败由 _start 独占处理，不同时再启动一次自动恢复。
        if (!client.released && !this.host.launch?.dshFallback) setTimeout(() => this.recover(client, error), 0);
      });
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
      // 早于本轮开始的帧属于上一轮（迟到），不显示进这一轮。
      if (Number(row.at) && Number(this.active.at) && Number(row.at) < Number(this.active.at)) return;
      if (Number(row.at) && !this.active.cancelling && !this.active.accepted)
        this.acknowledge({preserveUnknown:true});
      live.attempts.set(key, { at: Date.now(), text: '', thinking: '' });
      return;
    }
    if (frame.type === 'end') return;
    const attempt = live.attempts.get(key);
    if (frame.type === 'regenerating' && attempt?.text.trim() && !this.active.cancelling) {
      this.dropLive('thought');
      live.retrying=true;
      live.retryItem=turnId+':live:message:'+key;
      this.contentRevision++;
      this.emit('items');
      return;
    }
    const chunk = frame.chunk;
    if (!attempt || !chunk || !['text-delta', 'reasoning-delta'].includes(chunk.type)) return;
    const thinking = chunk.type === 'reasoning-delta';
    attempt[thinking ? 'thinking' : 'text'] += chunk.text || '';
    const id = `${turnId}:live:${thinking ? 'thought' : 'message'}:${key}`;
    if (!thinking && live.retrying) {
      if (!/\S/.test(attempt.text)) return;
      for (const [oldId,old] of this.items)
        if (old.live && old.type==='agentMessage' && oldId!==id) this.items.delete(oldId);
      live.retrying=false;
    }
    const item = this.items.get(id) || { id, type: thinking ? 'reasoning' : 'agentMessage', text: '', live: true, hubStartedAt: attempt.at };
    item.text = attempt[thinking ? 'thinking' : 'text'];
    if (thinking) item.summary = [item.text];
    this.items.set(id, item);
    this.contentRevision++;
    if (!thinking && !live.firstTextSent && /\S/.test(chunk.text || '')) {
      live.firstTextSent = true;
      this.emit('items', { dshFirstText: true });
    } else this.emit('items');
  }

  queueControls(record) {
    if (!this.active && record.status !== 'held') return;
    return {dshQueue:true, canSteer:Boolean(this.active?.steerToken && !this.active.cancelling
      && record.status === 'queued' && !record.attachments.length && !record.requireTranscriptIdentity
      && this.host.plan && !this.storageError && this.runtime.connection === 'connected')};
  }

  async steerQueued(record) {
    const queue=this.promptQueue;
    if (!this.queueControls(record)?.canSteer || queue.cancelled(record))
      throw new Error('这条消息暂时不能插话');
    const id='hub-steer:'+require('node:crypto').randomUUID(), token=this.active.steerToken;
    Object.assign(record,{status:'steering',steerId:id,steerToken:token});
    try {
      // Mark non-replayable on disk before the child can observe it.
      queue.save();
      await this.host.plan.send({type:'steer', sessionId:this.threadId, token, id, text:record.text});
    } catch (error) {
      if (queue.records.includes(record) && record.status==='steering')
        this.holdSteer(record,require('./acp-prompt-queue').steerWarning);
      throw error;
    }
    return {ok:true};
  }

  holdSteer(record, reason) {
    record.status='held';
    record.reason=reason;
    this.promptQueue.save();
    this.promptQueue.notify('queue-held',record);
  }

  steerEvent(message) {
    const {type,token,id}=message, active=this.active, queue=this.promptQueue;
    if (type==='running') {
      if (active.cancelling || message.at < active.at) return;
      active.steerToken=token;
      if (!active.accepted) this.acknowledge({preserveUnknown:true});
      if (queue.records.length) queue.publish();
      return;
    }
    if (!token || active.steerToken!==token) return;
    if (type==='cleanupFailed') {
      this.emit('action-error','未能清理未读插话，请重新连接后核对会话。');
      this.client.fail(new Error('DSH 未读插话清理失败'));
      return;
    }
    if (type==='ended') return this.endSteering(active);
    const record=queue.records.find(r=>r.steerId===id && r.steerToken===token);
    if (!record) return;
    if (type==='rejected') return this.holdSteer(record,'本步已结束，插话未送达');
    // Submission is durable before the first assistant response. A later
    // read receipt is idempotent because this record has left the queue.
    if (type!=='recorded' && type!=='read') return;
    const item={id:active.turnId+':steer:'+id,type:'userMessage',clientId:record.id,
      steer:true,content:[{type:'text',text:record.text}],hubStartedAt:Date.now()};
    this.items.set(item.id,item);
    this.history.get(active.turnId).items=[...this.items.values()].filter(i=>!i.live);
    queue.records=queue.records.filter(r=>r!==record);
    this.receipts.set(record.id,{digest:record.digest,result:{ok:true,mode:'acp',
      sendStatus:'ok',clientSubmissionId:record.id,turnId:active.turnId,threadId:this.threadId}});
    this.contentRevision++;
    this.persist({onlyTurn:active.turnId,appendedItem:item});
    queue.publish();
    this.emit('items');
    // Confirm only this outbox entry. Do not replace the parent turn's owner.
    super.lifecycle('prompt-submitted',{clientSubmissionId:record.id,text:record.text,submittedAt:record.createdAt});
  }

  endSteering(active) {
    if (!active?.steerToken) return;
    const token=active.steerToken;
    delete active.steerToken;
    for (const r of this.promptQueue.records) {
      if (r.steerToken===token && r.status==='steering')
        this.holdSteer(r,require('./acp-prompt-queue').steerWarning);
    }
    if (this.promptQueue.records.length) this.promptQueue.publish();
  }

  dropLive(kind) {
    if (!this.active) return;
    if (this.live?.turnId !== this.active.turnId) this.live = { turnId: this.active.turnId, attempts: new Map(), committedAt: 0 };
    const live = this.live;
    let dropped = false;
    for (const [id, item] of this.items) {
      if (item.live && (!kind || id.includes(`:live:${kind}:`))) { this.items.delete(id); dropped = true; }
    }
    if (kind === 'message' || !kind) { live.retrying=false; live.committedAt = Date.now(); live.attempts.clear(); }
    if (dropped) { this.contentRevision++; this.emit('items'); }
  }

  notification(message) {
    const kind = message?.method === 'session/update' && message.params?.sessionId === this.threadId ? message.params.update?.sessionUpdate : null;
    if (this.liveTap && kind === 'agent_thought_chunk') this.dropLive('thought');
    if (this.liveTap && kind==='tool_call' && this.live?.retrying) this.dropLive();
    if (this.liveTap && kind === 'agent_message_chunk') this.dropLive('message');
    return super.notification(message);
  }

  ackStillAlive(_active,ms) {
    const pending=this.host?.plan?.pending;
    if (pending) for (const request of pending.values())
      if (request.compact && request.member===this.client) return ms;
    return 0;
  }

  // Partial replies are display-only. A quota string in one must not trigger
  // automatic rerouting and resubmission through the failure event.
  finalText() {
    return this.blocks().filter(b=>!b.id?.endsWith(':message:partial')).map(b=>b.text).join('\n\n');
  }

  // 写到单步输出上限（max_tokens）算完成；失败时把 DSH 原文换成一行人话（core/dsh-turn-outcome.js）。
  finish(active, status, error, nativeResult) {
    if (this.runtime.dshRateLimit?.turnId===active.turnId) this.runtime={...this.runtime,dshRateLimit:null};
    this.endSteering(active);
    const stop = nativeResult && nativeResult.stopReason;
    if (stop) status = dshStopStatus(stop);
    if (this.live) {
      // A transport retry may replay the same prefix. Keep only the most recent
      // visible answer, never reasoning or a completed step (dropLive removed it).
      let partial;
      for (const [id,item] of this.items) if (item.live) {
        if (item.type==='agentMessage' && item.text?.trim() && !partial?.text.startsWith(item.text)) partial=item;
        this.items.delete(id);
      }
      const stoppedDuringRetry=status==='interrupted' && this.live.retrying;
      this.live=null;
      if (partial && (status==='failed' || stoppedDuringRetry) && stop!=='refusal') {
        const item={id:active.turnId+':message:partial',type:'agentMessage',
          hubStartedAt:partial.hubStartedAt,hubFailureNotice:true,
          text:'回复未完成，以下是中断前收到的部分内容。\n\n'+partial.text};
        this.items.set(item.id,item);
        this.persist({onlyTurn:active.turnId,appendedItem:item});
      }
    }
    if (status === 'failed') error = active.rateLimitSeconds
      ? '服务端限流，服务端要求等待 '+active.rateLimitSeconds+' 秒，超过自动重试上限，请稍后再试。'
      : dshFailureText(stop === 'refusal' ? 'refusal' : error,{card:true});
    else if (status === 'completed') error = null;
    return super.finish(active, status, error, nativeResult);
  }

  loadHistory(options) {
    super.loadHistory(options);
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

  // 模型、思考强度、权限模式都走 ACP 原生配置（session/set_config_option，按会话生效，不影响共享进程里的其他会话）。
  // 中途换模型（W2 第 6 项，2026-12-12）：DSH 卡片报了模型配置项就切；没报（旧版 DSH）仍提示去后台终端里切。
  // 审查 W2 P1-1：判断依据是 DSH 实际生效的模型（模型配置项当前值），不是 Hub 记的 options.model——
  // 共享宿主按别的会话的模型起来、终端里 /model 换过再切回卡片时，两者会不一致，启动 / 恢复期也要真同步。
  async configure(request = {}, starting = false) {
    const { model, ...rest } = request;
    if (model && !starting && !this.configOptions) await this.start(); // 冷启动还没连上时先等连上（审查 P2-1）
    const modelOption = this.configOptions?.find(o => o.category === 'model' || o.id === 'model');
    const actual = modelOption ? dshModelOf(modelOption.currentValue) : '';
    if (model && modelOption && actual !== model) {
      try { return await super.configure({ model, ...rest }, starting); }
      finally { if (this.currentModel) this.options.model = this.currentModel; } // 恢复、重连沿用实际模型；同带思考强度半成功时也不分裂
    }
    if (model && !modelOption && !starting && model !== (this.currentModel || this.options.model)) {
      throw new Error('这个版本的 DSH 卡片不支持中途切换模型，请点「后台」在真实终端里切换');
    }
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

  async fork(turnId) {
    const member=this.client;
    if(this.active || this.forking || this.configuring || this.attachingTools || this.runtime.requests?.length || this.promptQueue?.records?.length ||
       this.runtime.submission?.status==='unknown' || this.runtime.dshGoal?.phase==='active')
      throw new Error('请等当前回复结束后再创建分支。');
    if(this.closed || !member?.canFork || member.closed || member.sessionId!==this.threadId ||
       this.runtime.connection!=='connected' || !this.host.plan || this.importedCards?.length)
      throw new Error('当前会话不支持从回答创建分支。');
    const turns=this.fullHistory();
    const index=turnId===undefined ? turns.length-1 : turns.findIndex(t=>t.id===turnId);
    const turn=turns[index];
    const messageId=require('./dsh-turn-outcome').forkAnswerId(turn);
    if(!messageId || (this.trimmedTurns && turns.length<=this.history.size))
      throw new Error('无法定位这条回答，请刷新会话后再试。');
    this.forking=true;
    try {
      const sessionId=await this.host.plan.fork(member,messageId);
      if(typeof sessionId!=='string'||!sessionId||sessionId===this.threadId||this.client!==member||member.closed||this.closed)
        throw new Error('DSH 未确认分支已创建，请检查原会话。');
      return {dshNative:true,sessionId,home:this.options.home,history:turns.slice(0,index+1)};
    } finally { this.forking=false; }
  }

  async reconnect() {
    await this.client?.release?.();
    return super.reconnect();
  }

  // Check at dispatch, including messages queued while a previous turn was
  // running. An empty profile must have no listener or model-visible tools.
  async _send(text, options) {
    if (!this.options.createSessionTools && this.options.probeSessionTools &&
        this.capabilities?.mcpCapabilities?.http && this.capabilities?.sessionCapabilities?.resume &&
        this.threadId && !this.closed && !this.active && !this.configuring && !this.fellBack &&
        this.runtime.connection === 'connected' && !this.storageError) {
      const factory = this.options.probeSessionTools();
      if (factory && !this.attachingTools) {
        const client = this.client;
        this.attachingTools = (async () => {
          await client.release();
          if (this.closed || this.killing || this.fellBack || this.client !== client) throw handoverError();
          // Already released successfully. Detach before close so a planned
          // rebind cannot report host loss or mark queued prompts as held.
          this.client = null;
          client.close();
          this.options.createSessionTools = factory;
          await super.reconnect({ preservePending: true });
        })().finally(() => { this.attachingTools = null; });
      }
    }
    if (this.attachingTools) {
      try { await this.attachingTools; }
      catch (error) { error.notSent = true; throw error; }
    }
    return super._send(text, options);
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

  // 轮次终态事件带上本轮的提交身份（clientSubmissionId = 群聊 attemptId）：群聊只收身份对得上的完成事件，
  // 缺了会被拒收、一直等到超时。基类已带时不改。覆盖 finish 的完成 / 失败 / 中断、后端退出、原地恢复、回落终端各条路径。
  lifecycle(type, extra = {}) {
    // 只有轮次生命周期事件在没带 turnId 时才按当前 runtime.turnId 补；别的事件不猜，免得补上上一轮的编号。
    const turnId = extra.turnId ?? (TURN_EVENTS.has(type) ? this.runtime?.turnId : null);
    if (type === 'prompt-submitted' && extra.clientSubmissionId && this.active?.turnId) {
      (this.turnSubmissions ||= new Map()).set(this.active.turnId, extra.clientSubmissionId);
      if (this.turnSubmissions.size > 64) this.turnSubmissions.delete(this.turnSubmissions.keys().next().value);
    }
    if (!extra.clientSubmissionId && turnId) {
      const id = (this.active && this.active.turnId === turnId ? this.active.id : null) || this.turnSubmissions?.get(turnId) || null;
      if (id) extra = { ...extra, clientSubmissionId: id };
    }
    return super.lifecycle(type, extra);
  }

  // 卡片已决定改回终端：新消息不再交给这个正在收尾的会话，按 CodeAgent 回落同一口径抛「交接中、没发出」，
  // 由发送方等终端建好后重发。
  async send(text, options = {}) {
    if(this.forking) throw Object.assign(new Error('正在创建分支，请稍后再发送。'),{notSent:true});
    if (this.fellBack) throw handoverError();
    if(this.active && this.runtime.dshGoal?.phase==='active' && /^\s*\/goal\s+(pause|clear)\s*$/.test(text)
        && !options.attachments?.length && !options.externalPrompt) {
      if (this.closed || this.active.cancelling || this.runtime.connection!=='connected' || this.runtime.requests?.length)
        throw Object.assign(new Error('目标状态已变化，请发送 /goal 查看。'),{notSent:true});
      await this.host.plan.controlGoal(this.client,text.trim().endsWith('clear'));
      return {ok:true,mode:'acp-command',sendStatus:'ok'};
    }
    if (this.active && /^\s*\/goal(?:\s|$)/.test(text) &&
        (!options.clientSubmissionId || (this.active.id!==options.clientSubmissionId && !this.receipts.has(options.clientSubmissionId))))
      throw Object.assign(new Error('请等当前回复结束后再发送目标命令。'),{notSent:true});
    try { return await super.send(text, options); }
    // 用户取消启动的那条（startCancelled）不改写成「交接中」：交接会让发送方等终端建好后重发，取消了的消息照样发出去（复核 d97355388 P1-2）。
    catch (error) { if (this.fellBack && error?.notSent && !error.startCancelled) throw handoverError(); throw error; }
  }

  // 启动阶段（initialize、session/new 或 session/load）宿主就退出或启动失败：基类把这次启动记成失败、会话从此连不上，
  // 旧卡片接力也不会自动恢复（连接是 Hub 自己关的）。这里按回落处理：在途轮落成终态、改回终端；
  async _start() {
    const cancelSeq = this.startCancelSeq || 0;
    const run = async () => {
      const result = await super._start();
      if (this.host.launch?.dshFallback) delete this.host.launch.dshFallback;
      return result;
    };
    try {
      try { return await run(); }
      catch (error) {
        if (this.closed || this.killing || cancelSeq !== (this.startCancelSeq || 0) ||
            !this.host.launch?.dshFallback || this.storageError) throw error;
        // 仅启动阶段。已有编号的会话必须按原编号接回。
        const client = this.client;
        if (client?.sessionId && !this.options.resumeId) this.options.resumeId = client.sessionId;
        await this.host.useComplete(client);
        if (this.closed || this.killing || cancelSeq !== (this.startCancelSeq || 0)) throw error;
        return await run();
      }
    }
    catch (error) {
      // 用户在启动中点了停止（cancelStart）：不是启动失败，不改回终端，卡片停在「已取消启动」（复核 d97355388 P1-2）。
      const cancelled = (this.startCancelSeq || 0) !== cancelSeq;
      if (!cancelled && !this.managedByChannel && !this.closed && !this.killing) this.fallBack('DSH 卡片启动失败：' + (error?.message || error));
      throw error;
    }
  }

  // 改回终端（只做一次）：先给在途轮终态，再发 card-fallback，由主进程改建终端会话。
  fallBack(reason) {
    // 已经在关闭或被 kill（用户关掉、休眠、重建替换）：不再发回落，免得关掉的会话又被改建出来。
    if (this.fellBack || this.closed || this.killing) return;
    this.fellBack = true;
    this.abortInFlight();
    this.emit('card-fallback', { reason });
  }

  // 进程中断时把在途的轮次落成「已中断」：历史标 interrupted、readOutcome 按 turnId 可取，并发 turn-aborted，
  // 等这一轮的人（群聊卡片等）立刻收到终态，不必等到超时。原地恢复和回落终端两条路径都调用；只处理一次。
  abortInFlight(message = 'DSH 进程中断，这一轮没有跑完') {
    const interrupted = [...this.history.values()].filter(turn => turn.status === 'inProgress');
    const abortedAt = Date.now();
    const active = this.active;
    // 逐字实况的临时文本不落盘（与 finish 一致）。
    if (this.live) { for (const [id, item] of this.items) if (item.live) this.items.delete(id); this.live = null; }
    // 第 3 级：重启遗留的轮次（内存里已没有在途提交），从落盘的用户消息上取提交号。
    const submissionOf = turnId => (active && active.turnId === turnId ? active.id : null) || this.turnSubmissions?.get(turnId)
      || (this.history.get(turnId)?.items || []).find(item => item?.type === 'userMessage' && item.clientId)?.clientId || null;
    for (const turn of interrupted) {
      const clientSubmissionId = submissionOf(turn.id);
      this.history.set(turn.id, { ...turn, status: 'interrupted', hubCompletedAt: abortedAt, error: message });
      this.completed.set(turn.id, { text: '', status: 'interrupted', completedAt: abortedAt, error: message, ...(clientSubmissionId ? { clientSubmissionId } : {}) });
    }
    const submission = this.runtime.submission;
    if (submission?.status === 'unknown') this.runtime = { ...this.runtime, submission: { ...submission, status: 'reviewed' } };
    if (active) {
      clearTimeout(active.timer); clearTimeout(active.cancelTimer);
      // 还没确认收下的提交：让发送方拿到失败（已确认的 reject 无效果）。
      try { active.reject?.(Object.assign(new Error(message), { uncertain: true })); } catch {}
    }
    this.active = null;
    try { this.persist(); } catch (error) { console.warn('[dsh-card] 中断记录保存失败：', error?.message || error); }
    for (const turn of interrupted) {
      const clientSubmissionId = submissionOf(turn.id);
      try { this.lifecycle('turn-aborted', { turnId: turn.id, text: '', completedAt: abortedAt, finality: 'provider_final', message,
        ...(clientSubmissionId ? { clientSubmissionId } : {}) }); }
      catch (error) { console.warn('[dsh-card] 中断事件发送失败：', error?.message || error); }
    }
    return interrupted;
  }

  async recover(client, error) {
    if (this.managedByChannel) return;
    if (this.closed || this.killing || this.client !== client || this.recovering || this.fellBack || this.startCancelledClient === client) return;
    this.recovering = true;
    // 回落终端（审查 P1②）：在途那一轮同样先落成「已中断」，再交给终端改建。
    const fallBack = reason => this.fallBack(reason);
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
      const interrupted = this.abortInFlight();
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

const TURN_EVENTS = new Set(['turn-start', 'turn-started', 'turn-complete', 'turn-error', 'turn-aborted']);

function handoverError() {
  return Object.assign(new Error('这个会话正在改回终端方式，消息没有发出'), { code: 'SERVE_FALLBACK_HANDOVER', notSent: true });
}

module.exports = { DshCardSession };
