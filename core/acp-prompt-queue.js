'use strict';
const { randomUUID, createHash } = require('node:crypto');
const steerWarning='插话可能已送达，请先核对对话';
function holdReason(record, fallback) {
  return record.status==='steering' || record.reason===steerWarning ? steerWarning : fallback;
}
const fingerprint = (text, attachments) => createHash('sha256').update(JSON.stringify([text,attachments || []])).digest('hex');

function visibleQueuedText(text) {
  try { return require('./synthetic-user-filter').splitHubEnvelopes(text).text; } catch { return String(text || ''); }
}
// These are unsent user intents, never a replay of an uncertain native RPC.
class AcpPromptQueue {
  constructor(session) { this.session=session;this.records=[];this.launching=null;this.guards=new WeakMap(); }
  // 排队的这条被停止了没有。取消条件是函数，只在本进程里记着，不随记录落盘。
  cancelled(record) { try { const ok=this.guards.get(record);return !!ok && !ok(); } catch { return false; } }
  restore(records = []) { this.records=records.map(r=>({...r,status:'held',reason:holdReason(r,'会话已恢复，请确认后发送')}));this.publish(); }
  // 预览只给界面看：剥掉 Hub 自己附带的规则 / 记忆索引块（core/hub-memory-service.js），只留用户原话（与点停止退回输入框同一口径）。
  snapshot() { return this.records.map(record=>{
    const {id,text,status,reason}=record;
    return {id,preview:visibleQueuedText(text).slice(0,1200),length:text.length,status,reason,
      ...this.session.queueControls?.(record)};
  }); }
  publish() {
    const s=this.session;
    s.runtime={...s.runtime,queued:this.snapshot(),revision:s.runtime.revision+1};
    s.emit('state',s.runtime);
  }
  // Queuing a user intent changes pendingPrompts, not any recorded turn.
  save() { this.session.persist({ metadataOnly: true });this.publish(); }
  hold(reason) {
    if(!this.records.length)return;
    const queued = this.records.filter(record => record.status !== 'held');
    for(const record of this.records) {record.reason=holdReason(record,reason);record.status='held';}
    this.save();
    for (const record of queued) this.notify('queue-held', record);
  }
  notify(type, record) {
    this.session.lifecycle?.(type, { clientSubmissionId: record.id, reason: record.reason });
  }
  async submit(text, options) {
    const s=this.session,id=options.clientSubmissionId || randomUUID(),digest=fingerprint(text,options.attachments);
    const old=this.records.find(r=>r.id===id);
    if(old) {if(old.digest!==digest)throw new Error('同一提交 ID 的正文或附件已变化');return this.receipt(old);}
    if(s.receipts.has(id)) {
      const previous=s.receipts.get(id);if(previous.digest!==digest)throw new Error('同一提交 ID 的正文或附件已变化');return previous.result;
    }
    if(s.active?.id===id) {if(s.active.digest!==digest)throw new Error('同一提交 ID 的正文或附件已变化');return s.active.ack;}
    if(this.records.length>=20 || this.records.reduce((n,r)=>n+r.text.length,0)+text.length>2*1024*1024)throw Object.assign(new Error('待发送消息已满，请先处理队列'),{notSent:true});
    // 图片附带计划随记录保存并透传（2026-12-04）：_send 不再重新规划，卡片下的灰字说明不丢。
    const record={id,digest,text,attachments:options.attachments || [],...(options.imagesPlanned?{imagesPlanned:true,imageNote:options.imageNote || ''}:{}),
      ...(options.requireTranscriptIdentity ? {requireTranscriptIdentity:true}:{}),status:'queued',createdAt:Date.now()};
    if(typeof options.shouldSubmit==='function')this.guards.set(record,options.shouldSubmit);
    this.records.push(record);
    try {this.save();}catch(error){this.records=this.records.filter(r=>r!==record);this.publish();error.notSent=true;throw error;}
    if(!s.active && !this.launching)return this.dispatch(record);
    return this.receipt(record);
  }
  receipt(record) {return {ok:true,sendStatus:'queued',mode:'acp',clientSubmissionId:record.id,message:record.status==='held'?'消息已保留，等待你确认发送':'消息已排队，当前轮结束后发送'};}
  async dispatch(record) {
    const s=this.session;
    this.launching=record;
    let durable=false, dequeued=false;
    try {
      return await s._send(record.text,{clientSubmissionId:record.id,attachments:record.attachments,
        ...(record.imagesPlanned?{imagesPlanned:true,imageNote:record.imageNote || ''}:{}),
        ...(record.requireTranscriptIdentity ? { requireTranscriptIdentity: true } : {}),
        onDurable:binding=>{
          durable=true;
          if (binding?.turnId) s.lifecycle('submission-bound', { ...binding, clientSubmissionId: record.id });
        },
        beforeStart:()=>{
          if(this.cancelled(record))throw Object.assign(new Error('消息已取消，未发送'),{notSent:true,stopped:true});
          if(record.status!=='queued' || s.closed || !this.records.includes(record))throw new Error('消息已暂停，未发送');
          dequeued=true;
          this.records=this.records.filter(r=>r!==record);this.publish();
        }});
    } catch(error) {
      // 已停止的不留在待发送里等人确认，直接去掉。
      if(!durable && this.cancelled(record)) {
        this.records=this.records.filter(r=>r!==record);
        try{this.save();}catch(storageError){error.queueStorageError=storageError;this.publish();}
        throw Object.assign(error,{notSent:true,stopped:true});
      }
      if(!durable && dequeued && !this.records.includes(record))this.records.unshift(record);
      if(this.records.includes(record)) {
        record.status='held';record.reason=error.message;
        try{this.save();}catch(storageError){error.queueStorageError=storageError;this.publish();}
        this.notify('queue-dispatch-failed', record);
      }
      throw error;
    } finally {this.launching=null;if(record.status==='held')this.publish();this.schedule();}
  }
  schedule() {
    if(this.scheduled)return;
    this.scheduled=setImmediate(()=>{
      this.scheduled=null;const s=this.session;
      // 上一条结果不明不再挡住排队的新消息：旧轮还在跑时 s.active 会挡，旧轮已结束（重连后）就照常发；
      // 结果不明时被暂停（held）的旧排队消息仍要用户确认，不在这里发。
      if(s.closed || s.active || this.launching || s.storageError || s.runtime.connection!=='connected'
          || s.configuring)return;
      const record=this.records.find(r=>r.status==='queued');
      if(record)this.dispatch(record).catch(error=>error?.stopped ? null : s.emit('action-error','待发送消息未完成：'+error.message));
    });
  }
  removeUnsent(id, { heldOnly = false } = {}) {
    const index = this.records.findIndex(record => record.id === id && (!heldOnly || record.status === 'held'));
    if (index < 0) return false;
    const [record] = this.records.splice(index, 1);
    try { this.save(); }
    catch (error) {
      // The old disk snapshot is restored held on restart. In this process,
      // hold it too so a failed save cannot launch a withdrawn message.
      record.status = 'held';
      record.reason = '撤回未能保存，消息已暂停发送';
      this.records.splice(index, 0, record);
      throw error;
    }
    return true;
  }
  action(id, action, epoch) {
    const s=this.session;
    if(epoch!==s.runtime.epoch || s.closed)throw new Error('待发送消息来自旧连接');
    const record=this.records.find(r=>r.id===id);if(!record)throw new Error('消息已发送或移除');
    if(this.launching===record)throw new Error('消息正在提交，请等待确认');
    if(record.status==='steering')throw new Error('正在插话，请等待本步结束');
    if(action==='steer' && s.steerQueued)return s.steerQueued(record);
    const previous=this.records.map(entry=>({...entry}));
    if(action==='remove')this.records=this.records.filter(r=>r!==record);
    else if(action==='resume') {
      if(s.runtime.connection!=='connected' || s.runtime.submission?.status==='unknown' || s.active?.cancelling)throw new Error('请先核对当前连接和轮次');
      record.status='queued';delete record.reason;
    }else throw new Error('未知队列操作');
    try {this.save();}
    catch(error){this.records=previous;this.publish();throw error;}
    if (action === 'remove') this.notify('queue-removed', record);
    this.schedule();return {ok:true};
  }
}
module.exports={AcpPromptQueue,steerWarning};
