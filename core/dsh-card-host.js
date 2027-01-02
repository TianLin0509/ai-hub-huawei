'use strict';
// DSH 卡片试点的共享进程：同一线路、模型和账号的几个会话共用一个 DSH ACP 进程。
// 实测 3 个会话约 350 MB，3 个真实终端约 1060 MB。反代按 Key 粘号，所以一个进程最多放 4 个会话，
// 再多就开下一个进程、用下一个 Key，账号负载不会全压在一个号上。
const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { AcpClient } = require('../main/acp-client');
const { withDshSessionOp } = require('./dsh-session-ops');
const { PlanBridge, prefix:planPrefix } = require('./dsh-plan-bridge');

const CAPACITY = 4;
const IDLE_CLOSE_MS = 60_000;
const CLOSE_TIMEOUT_MS = 8_000;
const START_TIMEOUT_MS = 150_000;

// 一个会话看到的连接：接口和 AcpClient 一样，消息按 sessionId 分流，关闭时只释放自己的会话。
// 释放失败保持原绑定；旧的卡片接力（strict=false）逐字节保持原样。
class HostedAcpClient extends EventEmitter {
  constructor(host, { strict = false, createSessionTools, permissionPolicy, approvalTimeoutMs=120000 } = {}) {
    super();
    this.host = host;
    this.sessionId = null;
    this.closed = false;
    this.strict = strict === true;
    this.createSessionTools = createSessionTools;
    this.permissionPolicy = permissionPolicy;
    this.toolApprovals = new Map();
    this.approvalTimeoutMs=approvalTimeoutMs;
    this.bindGeneration = 0;
  }
  get proc() { return this.host.client?.proc || null; }
  get incoming() {
    const ids = this.host.client?.incoming || new Set();
    return this.toolApprovals.size ? new Set([...ids,...this.toolApprovals.keys()]) : ids;
  }
  async start() {
    if (this.closed) throw new Error('ACP 连接已关闭');
    const initialized = await this.host.ensure();
    if (!this.closed && this.createSessionTools && initialized?.agentCapabilities?.mcpCapabilities?.http && !this.tools) {
      try {
        this.tools = this.createSessionTools();
        this.tools.authorize = request => this.approveTool(request);
        this.endpoint = await this.tools.connect();
      } catch {
        // The optional listener can fail before the conversation is bound.
        // Never forward socket errors or configuration details to the card.
        try { this.dropTools(); }
        catch { this.emit('diagnostic','DSH 工具入口关闭失败'); }
        this.emit('tools-unavailable');
      }
    }
    // Capabilities are per member. Never mutate the shared handshake.
    this.memberCaps={...initialized.agentCapabilities,sessionCapabilities:{...initialized.agentCapabilities?.sessionCapabilities}};
    if (this.host.launch?.dshVersionLabel) this.memberCaps.dshVersionLabel=this.host.launch.dshVersionLabel;
    delete this.memberCaps.sessionCapabilities.fork;
    return {...initialized,agentCapabilities:this.memberCaps};
  }
  dropTools() {
    if(this.servicesId){
      this.host.plan?.send({type:'services',sessionId:this.sessionId,id:this.servicesId,text:''}).catch(()=>{});
      this.servicesId=this.servicesReady=null;
    }
    this.host.plan?.cancel(this);
    this.cancelToolApprovals();
    const tools = this.tools;
    this.tools = this.endpoint = null;
    tools?.dispose();
  }
  cancelToolApprovals() {
    for(const pending of this.toolApprovals.values()) pending.cancel();
  }
  approveTool({title,kind,rawInput,remember,signal,forceConfirmation}) {
    if(this.closed || !this.sessionId || !this.tools || this.released || signal?.aborted) return false;
    if(this.permissionPolicy==='bypass' && !forceConfirmation) return true;
    if(!this.listenerCount('request'))return false;
    this.toolApprovalPrefix ??= 'mcp-'+randomUUID()+'-';
    const id=this.toolApprovalPrefix+randomUUID();
    return new Promise(resolve=>{
      const finish=value=>{
        if(!this.toolApprovals.delete(id))return;
        clearTimeout(timer);
        signal?.removeEventListener('abort',cancel);
        resolve(value);
      };
      const cancel=()=>{
        finish(false);
        this.emit('tool-approval-expired',id);
      };
      const timer=setTimeout(cancel,this.approvalTimeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort',cancel,{once:true});
      this.toolApprovals.set(id,{finish,cancel,remember});
      this.emit('request',{id,method:'session/request_permission',params:{
        sessionId:this.sessionId,toolCall:{toolCallId:id,title,kind,rawInput,_meta:{forceConfirmation}},
        options:[{optionId:'allow',name:'允许一次',kind:'allow_once'},
          ...(remember?[{optionId:'always',name:'本会话始终允许此工具',kind:'allow_always'}]:[]),
          {optionId:'deny',name:'拒绝',kind:'reject_once'}]
      }});
    });
  }
  bind(sessionId) {
    this.sessionId = sessionId;
    this.bindGeneration += 1;
    this.host.bind(sessionId, this);
    if(this.tools?.serviceHint && this.host.plan){
      this.servicesId=randomUUID();
      this.servicesReady=this.host.plan.publishServices(this,this.servicesId,this.tools.serviceHint);
    }
  }
  request(method, params, timeoutMs) {
    if (this.closed) return Promise.reject(Object.assign(new Error('ACP 连接已关闭'), { notSent: true }));
    const client = this.host.client;
    if (!client) return Promise.reject(Object.assign(new Error('DSH 共享进程未就绪'), { notSent: true }));
    if (this.host.launch?.dshFallback && ['session/new','session/load','session/resume'].includes(method))
      timeoutMs = Math.min(timeoutMs || START_TIMEOUT_MS,45000);
    if (this.endpoint && ['session/new','session/load','session/resume'].includes(method)) {
      params = {...params,mcpServers:[...(params.mcpServers || []),this.endpoint]};
    }
    if (method==='session/prompt' && this.tools) {
      this.tools.refresh();
      // Only a new prompt starts a turn. Steering uses the separate plugin channel.
      this.tools.resetRepetition?.();
    }
    if (method==='session/prompt' && this.host.plan)
      return this.host.plan.prompt(this,client,params,timeoutMs);
    const probe=async result=>{
      this.canFork=!!(this.host.plan?.forkReady && await this.host.plan.fork(this)===true);
      if(this.canFork && this.memberCaps) this.memberCaps.sessionCapabilities.fork={dshNative:true};
      return result;
    };
    if (method === 'session/new') {
      return client.request(method, params, timeoutMs).then(result => { this.bind(result.sessionId); return probe(result); });
    }
    const restored=result=>{
      if (this.host.plan?.goalReady && !this.closed) {
        this.goalSnapshot=require('node:crypto').randomUUID();
        this.host.plan.send({type:'goalSnapshot',sessionId:params.sessionId,id:this.goalSnapshot}).catch(()=>{});
      }
      return probe(result);
    };
    if (this.strict && (method === 'session/resume' || method === 'session/load')) {
      // 同一会话的释放还没落定（含超时后结果未知）时不重新绑定，立即拒绝，由控制器决定等还是回滚。
      return withDshSessionOp(params.sessionId, 'load', () => {
        this.bind(params.sessionId);
        return client.request(method, params, timeoutMs).then(restored);
      });
    }
    if (method === 'session/resume' || method === 'session/load') {
      this.bind(params.sessionId);
      // 同一会话刚释放时，等写入锁放开再恢复。
      return this.host.settled(params.sessionId).then(() => client.request(method, params, timeoutMs)).then(restored);
    }
    return client.request(method, params, timeoutMs);
  }
  notify(method, params) {
    if(method==='session/cancel'){
      this.cancelToolApprovals();
      this.host.plan?.cancel(this,true);
    }
    if (!this.host.client) return Promise.reject(new Error('DSH 共享进程未就绪'));
    return this.host.client.notify(method, params);
  }
  respond(id, result, error, beforeWrite) {
    if (String(id).startsWith(planPrefix)) {
      if (!this.host.plan) return Promise.reject(new Error('计划确认通道已关闭'));
      return this.host.plan.respond(this,id,!error && (beforeWrite ? beforeWrite(result) : result));
    }
    const pending = this.toolApprovals.get(id);
    // A cancelled local request has no matching RPC on the shared host.
    if (!pending && this.toolApprovalPrefix && String(id).startsWith(this.toolApprovalPrefix))
      return Promise.resolve();
    if(pending){
      const value = !error && (beforeWrite ? beforeWrite(result) : result);
      const choice=!this.closed && value?.outcome?.outcome==='selected' && value.outcome.optionId;
      pending.finish(choice==='always' && pending.remember ? 'always' : choice==='allow');
      return Promise.resolve();
    }
    if (!this.host.client) return Promise.reject(new Error('DSH 共享进程未就绪'));
    return this.host.client.respond(id, result, error, beforeWrite);
  }
  // 释放这个会话的写入锁，之后真实终端才能接管。
  release() {
    if (this.strict) return this.releaseStrict();
    if (this.released) return this.released;
    const sessionId = this.sessionId;
    this.released = sessionId ? this.host.closeSession(sessionId, this) : Promise.resolve();
    this.dropTools();
    return this.released;
  }
  // 严格释放：按绑定代号区分，同一代号只合并在途或已成功的那次；失败不记住，下一次交接重新发 close。
  releaseStrict(options) {
    const sessionId = this.sessionId;
    if (!sessionId) {
      this.dropTools();
      return Promise.resolve({ closed: true, noSession: true });
    }
    const generation = this.bindGeneration;
    if (this.strictRelease?.generation === generation) return this.strictRelease.promise;
    const promise = this.host.closeSessionStrict(sessionId, this, options).then(result => {
      if (this.strictRelease?.promise === promise && this.bindGeneration === generation) {
        this.released = promise;
        this.dropTools();
      }
      return result;
    }, error => {
      if (this.strictRelease?.promise === promise) this.strictRelease = null;
      throw error;
    });
    this.strictRelease = { generation, promise };
    return promise;
  }
  disconnected(error) {
    if (this.closed) return;
    this.closed = true;
    this.dropTools();
    this.emit('disconnect', error);
  }
  fail(error) {
    if (this.closed) return;
    this.release().catch(() => {});
    this.disconnected(Object.assign(new Error(error?.message || 'ACP 连接已断开'), { uncertain: true }));
  }
  close() { this.fail(new Error('ACP 连接已关闭')); }
}

class DshCardHost extends EventEmitter {
  constructor({ scope, index, tag, createClient, idleCloseMs = IDLE_CLOSE_MS, onStopped }) {
    super();
    this.setMaxListeners(0);
    Object.assign(this, { scope, index, tag, createClient, idleCloseMs, onStopped });
    this.refs = 0;
    this.launch = null;
    this.client = null;
    this.ready = null;
    this.members = new Map();
    this.orphans = new Map();
    this.closing = new Map();
    this.stopped = false;
  }
  get pid() { return this.client?.proc?.pid || null; }
  setLaunch(launch) {
    this.launch ||= launch;
    // 结构化宿主才带增量帧旁路（core/dsh-acp-stream-tap.mjs）；旧卡片试点的启动参数里没有这个变量。
    this.streamLog ||= this.launch?.env?.AI_HUB_DSH_STREAM_LOG || null;
  }
  retain() {
    this.refs += 1;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
  release() {
    this.refs = Math.max(0, this.refs - 1);
    if (this.refs || this.stopped) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => { if (!this.refs) this.stop(); }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }
  ensure() {
    if (this.stopped) return Promise.reject(new Error('DSH 共享进程已结束'));
    if (this.ready) return this.ready;
    if (!this.launch) return Promise.reject(new Error('DSH 共享进程缺少启动参数'));
    // 仅在宿主首次初始化失败时换一次；已绑定的会话和模型请求都不会重放。
    const pending = this.initialize().catch(error => {
      if (this.ready === pending) this.ready = null;
      throw error;
    });
    this.ready = pending;
    return pending;
  }
  async initialize() {
    const fallback = this.launch.dshFallback;
    try {
      return await this.startClient();
    } catch (error) {
      if (!fallback || this.stopped) throw error;
      this.launch = fallback();
      this.runtimeKey = null;
      return this.startClient();
    }
  }
  canFallback(member) {
    return !this.stopped && this.refs === 1 && !!this.launch?.dshFallback &&
      [...this.members.values()].every(other => other === member);
  }
  async useComplete(member) {
    // 首次加载还未成功，宿主尚未共享。不能等卡死的进程响应 session/close。
    if (!this.canFallback(member)) throw new Error('DSH 已在使用中');
    const next = this.launch.dshFallback();
    const client = this.client;
    this.members.clear();
    member?.dropTools();
    if (client) { this.lost(client); client.close(); }
    this.launch = next;
    this.runtimeKey = null;
    return this.ensure();
  }
  async startClient() {
    // 和 DSH 真实终端用同一个启动等待时间：电脑很忙时冷启动可能超过 30 秒。
    const timeoutMs = Number(process.env.AI_HUB_DSH_START_TIMEOUT_MS) > 0 ? Number(process.env.AI_HUB_DSH_START_TIMEOUT_MS) : START_TIMEOUT_MS;
    const options = { ...this.launch, timeoutMs:this.launch.dshFallback ? Math.min(timeoutMs,45000) : timeoutMs, capabilities: { elicitation: { form: {} } } };
    delete options.dshFallback;
    options.spawn = (command,args,opts) => {
      const proc=(this.launch.spawn || require('node:child_process').spawn)(command,args,
        {...opts,stdio:[...opts.stdio,'ipc']});
      this.plan = new PlanBridge(this,proc);
      return proc;
    };
    const client = (this.createClient || (opts => new AcpClient(opts)))(options);
    this.client = client;
    if (this.streamLog) this.startStreamTap(client);
    client.on('notification', message => this.route(client, 'notification', message));
    client.on('request', message => this.route(client, 'request', message));
    client.on('diagnostic', text => { for (const member of new Set(this.members.values())) member.emit('diagnostic', text); });
    let starting = true, disconnected;
    client.on('disconnect', error => {
      if (starting) disconnected = error || new Error('DSH 启动中断');
      else this.lost(client,error);
    });
    try {
      const result = await client.start();
      if (disconnected || this.stopped) throw disconnected || new Error('DSH 共享进程已结束');
      starting = false;
      options.timeoutMs = timeoutMs;
      return result;
    } catch (error) {
      if (this.client === client) {
        this.client = null;
        this.plan?.close();
        this.plan = null;
        this.streamTail?.close();
        this.streamTail = null;
        client.close();
      }
      throw error;
    }
  }
  // 每个宿主进程一份增量帧文件，启动时清空，按会话 id 分给各卡片；读不到不影响整段消息。
  startStreamTap(client) {
    this.streamTail?.close();
    this.streamTail = null;
    try {
      require('node:fs').mkdirSync(require('node:path').dirname(this.streamLog), { recursive: true });
      require('node:fs').writeFileSync(this.streamLog, '');
    } catch (error) { console.warn('[dsh-card] 实况旁路不可用：', error?.message || error); return; }
    const { JsonlTail } = require('./jsonl-tail');
    const tail = new JsonlTail(this.streamLog, row => {
      if (client !== this.client || row?.type !== 'stream') return;
      this.members.get(row.sessionId)?.emit('stream', row);
    });
    this.streamTail = tail;
    tail.start().catch(() => {});
  }
  route(client, event, message) {
    if (client !== this.client) return;
    const sessionId = message.params?.sessionId;
    const member = this.members.get(sessionId);
    if (member) { member.emit(event, message); return; }
    if (!sessionId || event !== 'notification') {
      if (event === 'request') client.respond(message.id, null, { code: -32602, message: 'Unknown session' }).catch(() => {});
      return;
    }
    // session/new 的结果到达前，这个会话的通知先记下来。
    const queue = this.orphans.get(sessionId) || [];
    if (queue.length < 200) queue.push(message);
    this.orphans.set(sessionId, queue);
  }
  bind(sessionId, member) {
    this.members.set(sessionId, member);
    const queue = this.orphans.get(sessionId);
    this.orphans.delete(sessionId);
    for (const message of queue || []) member.emit('notification', message);
  }
  settled(sessionId) { return this.closing.get(sessionId) || Promise.resolve(); }
  // - 发 close 前不从路由表解绑：close 失败时会话仍在宿主里，通知和权限请求照常送到原卡片，不会被回 Unknown session；
  // - 只有 close 成功才解绑；失败 reject（DSH_CLOSE_FAILED）并通知该会话；
  // - 超时 reject（DSH_CLOSE_TIMEOUT，resultUnknown），但请求本身还在飞：会话级登记保留到迟到的回复落定，
  //   期间同一会话的接回 / 打开终端一律拒绝（不回滚重绑），迟到成功再解绑；
  // - 同一会话并发的 close 合并成一次。
  closeSessionStrict(sessionId, member, { timeoutMs = CLOSE_TIMEOUT_MS } = {}) {
    return withDshSessionOp(sessionId, 'close', op => {
      const client = this.client;
      // 宿主进程已不在：会话没有加载在任何地方，写入锁随进程释放。
      if (!client || client.closed) {
        if (this.members.get(sessionId) === member) this.members.delete(sessionId);
        return { closed: true, hostGone: true };
      }
      const startedAt = Date.now();
      const generation = member.bindGeneration;
      const request = Promise.resolve().then(() => client.request('session/close', { sessionId }, 0));
      const settle = request.then(result => {
        if (this.members.get(sessionId) === member) this.members.delete(sessionId);
        if (member.bindGeneration === generation) member.dropTools?.();
        return { closed: true, ms: Date.now() - startedAt, result };
      }, error => {
        // 宿主在 close 途中退出：会话随进程释放，算成功。
        if (client.closed || this.client !== client) {
          if (this.members.get(sessionId) === member) this.members.delete(sessionId);
          return { closed: true, hostGone: true, ms: Date.now() - startedAt };
        }
        throw Object.assign(new Error('DSH 释放会话失败：' + (error?.message || error)), { code: 'DSH_CLOSE_FAILED', cause: error });
      });
      const notifyFailure = error => { try { member?.emit?.('close-failed', { sessionId, error }); } catch {} };
      let timedOut = false;
      const raced = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          timedOut = true;
          op.markUnknown();
          op.holdUntil(settle);
          // 迟到的回复仍按正常路径解绑或保持绑定；这里只记一笔。
          settle.then(() => console.warn('[dsh-card] 释放会话的确认迟到，已按成功处理'), late => notifyFailure(late));
          reject(Object.assign(new Error(`DSH 释放会话 ${Math.round(timeoutMs / 1000)} 秒未确认，结果未知`), { code: 'DSH_CLOSE_TIMEOUT', resultUnknown: true }));
        }, timeoutMs);
        timer.unref?.();
        settle.then(value => { clearTimeout(timer); if (!timedOut) resolve(value); },
          error => { clearTimeout(timer); if (!timedOut) { notifyFailure(error); reject(error); } });
      });
      // 释放结果未知期间再来的 close 合并到在飞的那次请求，并重新计时。
      op.setJoinable(() => (timedOut ? Promise.race([settle, new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(new Error('DSH 释放会话仍未确认，结果未知'), { code: 'DSH_CLOSE_TIMEOUT', resultUnknown: true })), timeoutMs);
        t.unref?.();
        settle.finally(() => clearTimeout(t)).catch(() => {});
      })]) : raced));
      return raced;
    }, { join: true });
  }
  closeSession(sessionId, member) {
    if (this.members.get(sessionId) === member) this.members.delete(sessionId);
    const client = this.client;
    if (!client || client.closed) return Promise.resolve();
    // 写入锁没放开时 DSH 会拒绝第二个写入者（已实测），这里重试一次并留下日志，不把其他会话的进程杀掉。
    const close = () => Promise.resolve(client.request('session/close', { sessionId }, CLOSE_TIMEOUT_MS));
    const done = close().catch(() => (client.closed ? undefined : close()))
      .catch(error => console.warn('[dsh-card] 释放会话失败：', error?.message || error))
      .finally(() => { if (this.closing.get(sessionId) === done) this.closing.delete(sessionId); });
    this.closing.set(sessionId, done);
    return done;
  }
  lost(client, error) {
    if (client !== this.client) return;
    this.plan?.close();
    this.plan=null;
    this.streamTail?.close();
    this.streamTail = null;
    this.client = null;
    this.ready = null;
    this.closing.clear();
    this.orphans.clear();
    const members = [...new Set(this.members.values())];
    this.members.clear();
    for (const member of members) member.disconnected(error);
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.idleTimer);
    for (const member of new Set(this.members.values())) member.dropTools?.();
    this.plan?.close();
    this.plan=null;
    this.members.clear();
    this.onStopped?.(this);
    const client = this.client;
    this.streamTail?.close();
    this.streamTail = null;
    this.client = null;
    this.ready = null;
    client?.close();
  }
}

const pools = new Map();

function acquireDshCardHost(scope, { runtimeKey, tagFor, capacity = CAPACITY, createClient, idleCloseMs, dataDir, assistantSessionId = '', commandSessionId = '', skillEnv } = {}) {
  // 进程只在启动时读目录补丁。首次安装后保留正在用的会话，后续卡片改用已挂载目录的进程。
  const marketDir = dataDir && !assistantSessionId ? require('./skill-plaza/dsh-target').installedDshRoot(dataDir) : '';
  const skillKey = skillEnv && !assistantSessionId
    ? JSON.stringify(require('./skill-plaza/dsh-target').personalSkillRoots(skillEnv,marketDir)) : '';
  const pool = pools.get(scope) || [];
  pools.set(scope, pool);
  let host = pool.find(item => !item.stopped && item.refs < capacity && item.runtimeKey === runtimeKey && !item.launch?.dshFallback &&
    item.assistantSessionId === assistantSessionId && item.commandSessionId === commandSessionId && item.marketDir === marketDir && item.skillKey === skillKey);
  if (!host) {
    let index = 0;
    while (pool.some(item => item.index === index)) index += 1;
    host = new DshCardHost({ scope, index, tag: tagFor ? tagFor(index) : `dshcard-${scope}-${index}`, createClient, idleCloseMs,
      onStopped: stopped => {
        const list = pools.get(scope) || [];
        const at = list.indexOf(stopped);
        if (at >= 0) list.splice(at, 1);
        if (!list.length) pools.delete(scope);
      } });
    host.runtimeKey = runtimeKey;
    host.marketDir = marketDir;
    host.skillKey = skillKey;
    host.assistantSessionId = assistantSessionId;
    host.commandSessionId = commandSessionId;
    pool.push(host);
  }
  host.retain();
  return host;
}

const structuredHostScope = scope => 'structured:' + scope;
// 群聊卡片成员的宿主池：每人一个进程（capacity 1），同样带实况旁路；普通卡片会话的池不变。
const groupChatHostScope = scope => 'groupchat:' + scope;
// 宿主池名里的权限档后缀：完全放开（或没选）为空串，池名与以前一致；其余档各自一个池（不同档不能共用一个进程）。
const PERMISSION_CODES = { default: 'd', acceptEdits: 'a', plan: 'p', dontAsk: 'n', auto: 'u' };
function hostPermissionKey(permissionMode) {
  const mode = require('./permission-modes').normalize('deepseek-acp', permissionMode);
  if (!mode || mode === 'bypassPermissions') return '';
  return '|perm:' + (PERMISSION_CODES[mode] || String(mode).slice(0, 12)).replace(/[^\w-]/g, '');
}

function livePids() {
  return [...pools.values()].flat().filter(host => !host.stopped).map(host => Number(host.pid)).filter(pid => pid > 0);
}

function shutdownDshCardHosts() {
  const hosts = [...pools.values()].flat();
  for (const host of hosts) host.stop();
  pools.clear();
  return hosts.length;
}

module.exports = { DshCardHost, HostedAcpClient, acquireDshCardHost, shutdownDshCardHosts, structuredHostScope, groupChatHostScope, hostPermissionKey, livePids, CAPACITY, IDLE_CLOSE_MS };
