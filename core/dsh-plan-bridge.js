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
    if (m.type==='rateLimit') {
      const owner=this.host.members.get(m.sessionId);
      if (owner && !owner.closed) owner.emit('dsh-rate-limit',m);
      return;
    }
    if(m.type==='otherTool'){
      const owner=this.host.members.get(m.sessionId);
      if(owner && !owner.closed)owner.tools?.resetRepetition?.();
      return;
    }
    if (m.type==='forkReady') { this.forkReady=true; return; }
    if (m.type==='goalReady') { this.goalReady=true; return; }
    if (typeof m.id !== 'string') return;
    const {id,sessionId} = m;
    const member = this.host.members.get(sessionId);
    if (m.type==='goalSnapshot') {
      if (member && !member.closed && member.goalSnapshot===id)
        member.emit('dsh-goal',{phase:m.phase,objective:m.objective});
      return;
    }
    const entry = this.pending.get(id);
    if (entry?.fork) {
      if (m.type==='forkResult' && entry.sessionId===sessionId)
        entry.finish(member===entry.member && !member.closed && m.value);
      return;
    }
    if (entry?.goal) {
      if (m.type==='goalState' && sessionId===entry.sessionId && member===entry.member)
        entry.update(m);
      return;
    }
    if (entry?.compact) {
      if (m.type === 'compacted' && sessionId === entry.sessionId && member === entry.member)
        entry.finish(m.count);
      return;
    }
    if (m.type === 'question') {
      if (entry) return;
      const questions=m.questions;
      if (!member || member.closed || !Array.isArray(questions) || !questions.length) {
        this.send({type:'answer',id,sessionId,decision:'cancel'}).catch(()=>this.close());
        return;
      }
      // Use indexes for form keys. Model-provided ids are opaque values.
      const properties={};
      questions.forEach((q,i)=>{
        properties['t'+i]={type:'string'};
        if (q.options?.length) properties['s'+i]={type:'array',uniqueItems:true,
          maxItems:q.multiSelect?q.options.length:1,items:{type:'string',enum:q.options.map(o=>o.label)}};
      });
      this.pending.set(id,{member,sessionId,questions});
      member.emit('request',{method:'elicitation/create',id:prefix+id,params:{
        sessionId, message:questions[0].question, requestedSchema:{type:'object',properties},dshQuestions:questions
      }});
    } else if (m.type === 'review') {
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
  fork(member,messageId) {
    const sessionId=member.sessionId,id=randomUUID();
    if(!this.forkReady || member.closed || this.host.members.get(sessionId)!==member) return false;
    return new Promise(resolve=>{
      const finish=value=>{clearTimeout(timer);this.pending.delete(id);resolve(value);};
      const timer=setTimeout(()=>finish(false),messageId?30000:1500);
      this.pending.set(id,{sessionId,member,fork:true,finish});
      this.send({type:messageId?'forkAt':'forkProbe',id,sessionId,messageId}).catch(()=>finish(false));
    });
  }
  publishServices(member,id,text) {
    const sessionId=member.sessionId;
    return new Promise(resolve=>{
      const finish=ok=>{
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(ok);
      };
      // Older hosts may not load the plugin. Discovery still works there.
      const timer=setTimeout(()=>finish(false),1000);
      this.pending.set(id,{member,sessionId,finish});
      this.send({type:'services',sessionId,id,text}).catch(()=>finish(false));
    });
  }
  controlGoal(member,clear) {
    for (const [id,p] of this.pending) if (p.goal && p.member===member)
      return this.send({type:'goalStop',id,sessionId:p.sessionId,clear});
    throw notSent('目标状态已变化，请发送 /goal 查看。');
  }
  async nativePrompt(member,client,params,timeout) {
    // ACP returns at the first idle edge. A goal created by a tool can
    // already be armed for the next step even though ACP reports end_turn.
    const watch={};
    member.goalWatch=watch;
    try {
      const result=await client.request('session/prompt',params,timeout);
      if (!this.goalReady || member.closed || this.host.members.get(params.sessionId)!==member) return result;
      return await this.goal(member,params.sessionId,null,result,watch.cancelled || result?.stopReason==='cancelled');
    } finally {
      if (member.goalWatch===watch) delete member.goalWatch;
    }
  }
  goal(member,sessionId,line,original,cancelled=false) {
    if (member.closed || this.host.members.get(sessionId)!==member) throw notSent('会话已关闭');
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const entry={goal:true,sessionId,member,cancelled};
      let lastMessage,count=0,lastTool,terminal;
      const drained=tail=>!tail || (tail.toolCallId ? tail.toolCallId===lastTool :
        lastMessage===tail.messageId && count>=tail.count);
      const observe=m=>{
        const u=m.params?.update;
        if (m.params?.sessionId!==sessionId) return;
        if (u?.sessionUpdate==='agent_message_chunk' && u.content?.type==='text' && u.content.text) {
          count=lastMessage===u.messageId?count+1:1;
          lastMessage=u.messageId;
        }
        if (u?.sessionUpdate==='tool_call_update') lastTool=u.toolCallId;
        if (terminal && drained(terminal.tail)) update(terminal);
      };
      member.on('notification',observe);
      const finish=phase=>{
        if (!this.pending.delete(id)) return;
        member.off('notification',observe);
        clearTimeout(timer);
        // An ordinary reply already finished. Failing to inspect goals must not
        // turn it into an error; still stop any goal that may be running.
        if (!line && !entry.accepted && !entry.cancelled && (!phase || phase==='error')) {
          this.send({type:'goalStop',id,sessionId}).catch(()=>{});
          return resolve(original);
        }
        if (phase==='cancelled' || !phase) {
          this.send({type:'goalStop',id,sessionId}).catch(()=>{});
          member.emit('dsh-goal',null);
          if (!phase) return reject(new Error('未确认目标状态，请发送 /goal 查看。'));
          return resolve({stopReason:'cancelled'});
        }
        if (entry.cancelled) return resolve({stopReason:'cancelled'});
        if (phase==='unchanged') return resolve(original);
        if (phase==='failed' || (phase==='error' && (entry.accepted || !line))) {
          if (phase==='error') member.emit('dsh-goal',null);
          return reject(new Error('目标执行失败，请发送 /goal 查看。'));
        }
        if (phase==='error') return reject(notSent('未能执行目标命令，请检查 DSH 版本和当前目标。'));
        const reason=phase==='blocked' && ({
          'round-limit':'目标已达续跑轮数上限。',
          'queue-failed':'目标续跑排队失败。',
          'prompt-rejected':'目标续跑请求未被接受。'
        })[entry.reason];
        const status=reason || ({none:'当前没有目标。',paused:'目标已暂停。',blocked:'目标遇到阻碍。',complete:'目标已完成。'})[phase];
        const text=entry.incomplete ? status+'\n'+'本轮最后的输出可能不完整，请核对后再继续。' : status;
        member.emit('notification',{method:'session/update',params:{sessionId,update:{
          sessionUpdate:'agent_message_chunk',content:{type:'text',text:'\n'+text}
        }}});
        const interrupted=entry.incomplete || (entry.accepted && phase!=='complete');
        resolve({stopReason:interrupted?'cancelled':'end_turn'});
      };
      let timer=setTimeout(()=>finish(false),10000);
      const update=message=>{
        const {phase,objective,failed,tail}=message;
        if (!line && phase==='unchanged') return finish(phase);
        if (!['active','paused','blocked','complete','none'].includes(phase)) return finish('error');
        clearTimeout(timer);
        if (phase!=='active' && !drained(tail)) {
          terminal=message;
          timer=setTimeout(()=>{
            // Missing stdout must not discard a confirmed native terminal state.
            entry.incomplete=true;
            update({...message,tail:null});
          },5000);
          return;
        }
        entry.reason=message.reason;
        if (phase==='active') entry.accepted=true;
        member.emit('dsh-goal',phase==='none'?null:{phase,objective});
        if (phase!=='active') finish(failed?'failed':phase);
      };
      this.pending.set(id,Object.assign(entry,{finish,update}));
      this.send({type:line?'goal':'goalInspect',sessionId,id,line,cancelled}).catch(()=>finish(false));
    });
  }
  async prompt(member,client,params,timeout) {
    member.goalSnapshot=null;
    if(member.servicesReady){
      const ready=member.servicesReady;
      await ready;
      if(member.closed || member.servicesReady!==ready || this.host.members.get(params.sessionId)!==member)
        throw Object.assign(new Error('DSH 会话已切换'),{notSent:true});
    }
    const {sessionId,prompt} = params;
    const text = prompt?.[0];
    const body = text?.type === 'text' ? text.text?.trimStart() : '';
    if (!params.externalPrompt && /^\/goal(?:\s|$)/.test(body)) {
      if (prompt.length!==1) throw notSent('请单独发送目标命令，不要附加文件。');
      return this.goal(member,sessionId,body.trim());
    }
    if (!params.externalPrompt && /^\/compact(?:\s|$)/.test(body)) {
      if (body.trim() !== '/compact' || prompt.length !== 1)
        throw notSent('请单独发送 /compact，不要附加文字或文件。');
      if (this.host.members.get(sessionId)!==member || member.closed) throw notSent('会话已关闭');
      const id=randomUUID();
      const count=await new Promise(resolve=>{
        const finish=value=>{
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          if (value===false || value==='cancelled') this.send({type:'abortCompact',sessionId,id}).catch(()=>{});
          resolve(value);
        };
        const timer=setTimeout(()=>finish(false),300000);
        this.pending.set(id,{compact:true,member,sessionId,finish});
        this.send({type:'compact',sessionId,id}).catch(()=>finish(false));
      });
      if (count==='cancelled') return {stopReason:'cancelled'};
      if (member.closed || this.host.members.get(sessionId)!==member || this.host.client!==client)
        throw notSent('会话已切换，未确认压缩结果。');
      if (!Number.isSafeInteger(count) || count<0) throw notSent('未确认上下文压缩成功，请检查 DSH 版本和会话状态。');
      member.emit('notification',{method:'session/update',params:{sessionId,update:{
        sessionUpdate:'agent_message_chunk',content:{type:'text',text:count?'已压缩 '+count+' 条历史记录。':'暂时没有可压缩的历史记录。'}
      }}});
      return {stopReason:'end_turn'};
    }
    if (params.externalPrompt || !/^\/plan(?:\s|$)/.test(body))
      return this.nativePrompt(member,client,params,timeout);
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
    return this.nativePrompt(member,client,{...params,prompt:[{...text,text:task},...prompt.slice(1)]},timeout);
  }
  async respond(member,requestId,value) {
    const id=requestId.slice(prefix.length);
    const entry=this.pending.get(id);
    if (!entry || entry.finish || entry.member !== member || this.host.members.get(entry.sessionId)!==member || member.closed)
      throw new Error('计划确认已失效');
    this.pending.delete(id);
    const content=value?.action==='accept' && value.content;
    if (entry.questions && content) {
      const answers=entry.questions.map((q,i)=>({
        id:q.id,selected:content['s'+i] || [],
        ...(content['t'+i]?.trim()?{custom:content['t'+i]}:{})
      }));
      return this.send({type:'answer',id,sessionId:entry.sessionId,answers});
    }
    await this.send({type:'answer',id,sessionId:entry.sessionId,
      decision:content?.decision || 'cancel',feedback:content?.feedback});
  }
  withdraw(id,entry) {
    this.pending.delete(id);
    entry.member.emit('dsh-plan-cancelled',prefix+id);
  }
  cancel(member,interrupt=false) {
    if(member.goalWatch)member.goalWatch.cancelled=true;
    for (const [id,p] of this.pending) if (p.member === member) {
      if (p.goal && interrupt) {
        p.cancelled=true;
        this.send({type:'goalStop',id,sessionId:p.sessionId}).catch(()=>p.finish(false));
      } else if (p.finish) p.finish(p.compact||p.goal?'cancelled':false);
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
