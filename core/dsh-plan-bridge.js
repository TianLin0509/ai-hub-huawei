'use strict';
const { randomUUID } = require('node:crypto');
const prefix = 'dsh-plan:';
const notSent = message => Object.assign(new Error(message), {notSent:true});
const schema = {type:'object', required:['decision'], properties:{
  decision:{type:'string', enum:['approve','discuss']}, feedback:{type:'string'}
}};

// One channel per host, one owner per request. Never accept answers from a
// replacement member, even if it has resumed the very same DSH session.
class PlanBridge {
  constructor(host, proc) {
    this.host = host;
    this.proc = proc;
    this.pending = new Map();
    proc.on('message', m => this.receive(m));
    proc.once('disconnect', () => this.close());
  }
  send(message) {
    return new Promise((resolve,reject) => {
      if (!this.proc?.connected) return reject(new Error('计划确认通道已关闭'));
      this.proc.send({hub:'dsh-plan',...message}, err => err ? reject(err) : resolve());
    });
  }
  receive(m) {
    if (!this.proc || m?.hub !== 'dsh-plan') return;
    if (['running','recorded','read','rejected','ended','cleanupFailed'].includes(m.type) && m.token) {
      const owner = this.host.members.get(m.sessionId);
      if (owner && !owner.closed) owner.emit('dsh-steer',m);
      return;
    }
    if(m.type==='otherTool'){
      const owner=this.host.members.get(m.sessionId);
      if(owner && !owner.closed)owner.tools?.resetRepetition?.();
      return;
    }
    if (typeof m.id !== 'string') return;
    const {id,sessionId} = m;
    const member = this.host.members.get(sessionId);
    const entry = this.pending.get(id);
    if (m.type === 'review') {
      if (!member || member.closed || !m.plan || entry) {
        this.send({type:'answer',id,sessionId,decision:'cancel'}).catch(()=>this.close());
        return;
      }
      this.pending.set(id,{member,sessionId});
      member.emit('request',{method:'elicitation/create',id:prefix+id,params:{
        sessionId, message:m.plan, requestedSchema:schema, dshPlanReview:true
      }});
    } else if (entry && entry.sessionId === sessionId) {
      if (m.type === 'receipt' && entry.finish) entry.finish(m.ok && member === entry.member);
      if (m.type === 'cancelled' && !entry.finish) this.withdraw(id,entry);
    }
  }
  async prompt(member,client,params,timeout) {
    const {sessionId,prompt} = params;
    const text = prompt?.[0];
    const body = text?.type === 'text' ? text.text?.trimStart() : '';
    if (params.externalPrompt || !/^\/plan(?:\s|$)/.test(body))
      return client.request('session/prompt',params,timeout);
    const task = body.slice(5).trim();
    const active = !/^off(?:\s|$)/i.test(task);
    if (!active && (task.length !== 3 || prompt.length > 1))
      throw notSent('请先单独发送 /plan off 退出计划模式，再发送任务或附件。');
    if (this.host.members.get(sessionId) !== member || member.closed) throw notSent('会话已关闭');
    const id = randomUUID();
    const switched = await new Promise(resolve => {
      const finish = ok => { clearTimeout(timer); this.pending.delete(id); resolve(ok); };
      const timer = setTimeout(()=>finish(false),5000);
      this.pending.set(id,{sessionId,member,finish});
      this.send({type:'set',id,sessionId,active}).catch(()=>finish(false));
    });
    if (!switched || member.closed || this.host.members.get(sessionId) !== member || this.host.client !== client)
      throw notSent('未确认 DSH 计划模式切换，任务未发送。请检查 DSH 版本和会话连接。');
    if (!active || (!task && prompt.length === 1)) {
      member.emit('notification',{method:'session/update',params:{sessionId,update:{
        sessionUpdate:'agent_message_chunk',content:{type:'text',text:active?'已进入计划模式。':'已退出计划模式。'}
      }}});
      return {stopReason:'end_turn'};
    }
    return client.request('session/prompt',{...params,prompt:[{...text,text:task},...prompt.slice(1)]},timeout);
  }
  async respond(member,requestId,value) {
    const id=requestId.slice(prefix.length);
    const entry=this.pending.get(id);
    if (!entry || entry.finish || entry.member !== member || this.host.members.get(entry.sessionId)!==member || member.closed)
      throw new Error('计划确认已失效');
    this.pending.delete(id);
    const content=value?.action==='accept' && value.content;
    await this.send({type:'answer',id,sessionId:entry.sessionId,
      decision:content?.decision || 'cancel',feedback:content?.feedback});
  }
  withdraw(id,entry) {
    this.pending.delete(id);
    entry.member.emit('dsh-plan-cancelled',prefix+id);
  }
  cancel(member) {
    for (const [id,p] of this.pending) if (p.member === member) {
      if (p.finish) p.finish(false);
      else {
        this.withdraw(id,p);
        this.send({type:'answer',id,sessionId:p.sessionId,decision:'cancel'}).catch(()=>this.close());
      }
    }
  }
  close() {
    this.proc=null;
    for (const [id,p] of this.pending) {
      if (p.finish) p.finish(false);
      else this.withdraw(id,p);
    }
    this.pending.clear();
  }
}
module.exports={PlanBridge,prefix};
