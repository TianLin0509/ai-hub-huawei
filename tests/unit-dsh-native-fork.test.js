'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DshCardSession}=require('../core/dsh-card-session');
const turns=['a','b'].map(id=>({id,status:'completed',items:[
  {type:'userMessage',text:'question'},
  {type:'agentMessage',id:id+':message:msg-'+id,text:'answer'}]}));
function source(){
  return {runtime:{connection:'connected'},threadId:'parent',options:{home:'home'},
    fullHistory:()=>turns,client:{sessionId:'parent',canFork:true},host:{plan:{
      fork:async(member,messageId)=>{assert.equal(member.sessionId,'parent');assert.equal(messageId,'msg-a');return 'child';}
    }}};
}
test('分支只继承指定回答为止的记录，使用原生消息编号',async()=>{
  const result=await DshCardSession.prototype.fork.call(source(),'a');
  assert.equal(result.sessionId,'child');
  assert.deepEqual(result.history,[turns[0]]);
  assert.equal(result.dshNative,true);
});
test('忙时拒绝分支，找不到回答时不退回最新一轮',async()=>{
  await assert.rejects(DshCardSession.prototype.fork.call({...source(),active:{}},'a'),/回复结束/);
  await assert.rejects(DshCardSession.prototype.fork.call(source(),'gone'),/回答/);
});
test('原生分支定位到匹配消息的轮末，拒绝无边界及子任务',async()=>{
  const {forkNative}=await import('../core/dsh-plan-plugin.mjs');
  const events=[{type:'assistant/message',data:{message:{id:'msg-a'}}},{type:'turn/end',seq:8},
    {type:'assistant/message',data:{message:{id:'msg-b'}}},{type:'turn/end',seq:12}];
  const seen=[];
  const session={id:'src',snapshotEvents:()=>events,data:{async fork(id,{at}){
    seen.push(at);return {async flush(){seen.push('flush')},async close(){seen.push('close')}};
  }}};
  const agent={status:'idle',session};
  const ctx={sessions:{get:()=>session,flush:async()=>{}},agents:{get:()=>agent}};
  assert.ok(require('../core/session-fork-plan').isSafeNativeSessionId(await forkNative(ctx,'src','msg-a')));
  assert.deepEqual(seen,[8,'flush','close']);
  const data=session.data;
  delete session.data;
  ctx.sessions.fork=(src,seq,id)=>{seen.push(seq);return {id}};
  await assert.rejects(forkNative(ctx,'src','msg-b'));
  assert.deepEqual(seen,[8,'flush','close']);
  session.data=data;
  events.pop();
  await assert.rejects(forkNative(ctx,'src','msg-b'));
  session.header={origin:'subagent'};
  await assert.rejects(forkNative(ctx,'src','msg-a'));
});

test('分支回执只交给原连接，换会话或断开后不会创建新卡片',async()=>{
  const {PlanBridge}=require('../core/dsh-plan-bridge');
  const proc=new (require('node:events').EventEmitter)();
  let request;
  proc.connected=true;
  proc.send=(msg,done)=>{request=msg;done();};
  const owner={sessionId:'source'};
  const host={members:new Map([['source',owner]])};
  const bridge=new PlanBridge(host,proc);
  assert.equal(await bridge.fork(owner),false);
  bridge.receive({hub:'dsh-plan',type:'forkReady'});
  const first=bridge.fork(owner,'answer');
  const receipt={...request,type:'forkResult',value:'child'};
  bridge.receive({...receipt,sessionId:'other'});
  assert.equal(bridge.pending.size,1);
  host.members.set('source',{...owner});
  bridge.receive(receipt);
  assert.equal(await first,false);
  assert.equal(await bridge.fork(owner),false);
  const second=bridge.fork(host.members.get('source'),'answer');
  proc.emit('disconnect');
  assert.equal(await second,false);
  assert.equal(bridge.pending.size,0);
});

test('加载会话服务后保留分支能力，卸载服务时才撤销',async()=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const channel=new (require('node:events').EventEmitter)();
  const replies=[];
  channel.connected=true;
  channel.send=(m,done)=>{replies.push(m);done();};
  const session={id:'source',snapshotEvents(){},data:{fork(){}}};
  let unload;
  install({on(){},effect(){},inject(keys,init){
    if(keys.includes('sessions'))init({
      sessions:{get:()=>session,flush(){}},effect(setup){unload=setup();}
    });
  }},channel);
  const probe=()=>{channel.emit('message',{hub:'dsh-plan',type:'forkProbe',sessionId:'source',id:'p'});return replies.at(-1).value;};
  assert.equal(probe(),true);
  unload();
  assert.equal(probe(),false);
});

test('目标完成附带状态文字时按原生回答分支，纯状态不提供分支',async()=>{
  const status={type:'agentMessage',text:'目标已完成。',id:'a:message:message:3'};
  const session=source();
  const t={...turns[0],items:[...turns[0].items,status]};
  session.fullHistory=()=>[t];
  assert.equal((await DshCardSession.prototype.fork.call(session,'a')).sessionId,'child');
  t.items=[status];
  await assert.rejects(DshCardSession.prototype.fork.call(session,'a'),/无法定位/);
});
test('从结构化 DSH 个人卡片分支保留接入范围和通道',()=>{
  const {planSessionFork}=require('../core/session-fork-plan');
  const source={id:'test',kind:'deepseek-acp',title:'原会话',runtimeBackend:'acp',
    acpSid:require('node:crypto').randomUUID(),channelPrimary:'structured',dshScope:'a'.repeat(24),
    acpCapabilities:{sessionCapabilities:{fork:{dshNative:true}}}};
  const plan=planSessionFork({source});
  assert.equal(plan.ok,true);
  assert.equal(plan.opts.dshScope,source.dshScope);
  assert.equal(plan.opts.channelPrimary,'structured');
  assert.equal(planSessionFork({source,overrides:{channelPrimary:null}}).opts.channelPrimary,undefined);
});

test('DSH 分支进群聊先核卡片通道，不能启动时不创建原生副本',async()=>{
  const {registerGroupChatForkIpc}=require('../main/ipc/groupchat-fork-handlers');
  const source={id:'dsh-src',kind:'deepseek-acp',status:'idle',runtimeBackend:'acp',
    permissionMode:'bypassPermissions',channelPrimary:'structured',dshScope:'a'.repeat(24),
    acpSid:require('node:crypto').randomUUID(),acpCapabilities:{sessionCapabilities:{fork:{dshNative:true}}}};
  let forks=0, launch;
  const config={companyCli:false,dshBackend:'api'};
  const api=registerGroupChatForkIpc({handle(){}},{
    getConfig:()=>config,meetingManager:{},sessionStore:{},
    sessionManager:{getNativeSession:()=>({fork:async()=>{forks++;return {dshNative:true};}})},
    addMeetingSubInternal:async(meetingId,kind,opts)=>{
      launch={...opts,meetingId,groupChatMember:true};
      return {session:{id:'child'}};
    },
  });
  for(const settings of [{companyCli:false},{companyCli:true,groupChatCardMembers:{dsh:false}}]){
    Object.assign(config,settings);
    assert.equal((await api.forkSessionIntoMeeting('m',source)).error,'dsh-group-card-unavailable');
    assert.equal(forks,0);
    assert.equal(api.forkabilityOf(source).ok,false);
  }
  config.groupChatCardMembers={dsh:true};
  assert.equal(api.forkabilityOf(source).ok,true);
  assert.equal((await api.forkSessionIntoMeeting('m',source)).ok,true);
  assert.equal(forks,1);
  assert.equal(launch.channelPrimary,undefined);
  assert.equal(require('../core/card-run-mode').usesCardDriver(source.kind,launch,config),true);
});

test('已画出的回答在能力到达后补分支入口，切终端时去掉，不误入复制菜单',()=>{
  const {patchCardActions}=require('../renderer/card-prefix-fork');
  const s={kind:'deepseek-acp',runtimeBackend:'acp'};
  const turns=new Map([['t',{role:'assistant',text:'答复',nativeOutcome:'completed',providerTurnId:'a',dshForkable:true}]]);
  const buttons=[];
  const card={dataset:{turnId:'t',sessionId:'s'},classList:{toggle(){}},
    ownerDocument:{createElement:()=>({dataset:{},remove(){buttons.splice(buttons.indexOf(this),1);}})},
    querySelector(q){
      if(q.includes('dsh-fork-answer'))return buttons[0];
      if(q.includes('card-actions-popover') && q.includes(':not(.card-copy-popover)'))return {append:b=>buttons.push(b)};
    }};
  const update=()=>patchCardActions([card],turns,()=>s);
  update(); assert.equal(buttons.length,0);
  s.acpCapabilities={sessionCapabilities:{fork:{dshNative:true}}};
  update();update();assert.equal(buttons.length,1);
  assert.equal(buttons[0].dataset.action,'dsh-fork-answer');
  s.runtimeBackend=null;update();assert.equal(buttons.length,0);
  s.runtimeBackend='acp';update();assert.equal(buttons.length,1);
  s.dshTerminalLog='log';update();assert.equal(buttons.length,0);
});

test('原生回答拆成多段后只有最终回答能分支，清爽视图同样可用',()=>{
  const {dshBranchVisible}=require('../renderer/card-prefix-fork');
  const {displayTurns}=require('../core/conversation-display');
  const {displayChatTurns}=require('../renderer/simple-chat-display');
  const session={kind:'deepseek-acp',runtimeBackend:'acp',acpCapabilities:{sessionCapabilities:{fork:{dshNative:true}}}};
  const turn={role:'assistant',id:'t',providerTurnId:'a',nativeOutcome:'completed',dshForkable:true,
    text:'已完成',displayMessages:[{id:'i',phase:'message',text:'先查资料'},{id:'f',phase:'message',text:'已完成'}]};
  for(const display of [displayTurns,displayChatTurns]){
    const cards=display([turn]);
    const visible=cards.filter(c=>dshBranchVisible(c,session));
    assert.equal(visible.length,1);
    assert.match(visible[0].text,/已完成/);
    for(const status of [null,'failed','interrupted'])
      assert.equal(display([{...turn,nativeOutcome:status}]).some(c=>dshBranchVisible(c,session)),false);
  }
});
