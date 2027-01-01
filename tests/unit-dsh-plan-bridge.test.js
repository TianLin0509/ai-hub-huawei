'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {HostedAcpClient}=require('../core/dsh-card-host');

function setup(){
  const sent=[],calls=[];
  const proc=Object.assign(new EventEmitter(),{connected:true,send(m,cb){sent.push(m); cb();}});
  const host={members:new Map(),client:{
    request:async(method,p)=>{calls.push(p);return {stopReason:'end_turn'};},
    notify:async()=>{},respond:async()=>{throw Error('unexpected ACP reply');}
  }};
  const {PlanBridge}=require('../core/dsh-plan-bridge');
  host.plan=new PlanBridge(host,proc);
  const add=id=>{const member=new HostedAcpClient(host);member.sessionId=id;host.members.set(id,member);return member;};
  const receive=m=>proc.emit('message',{hub:'dsh-plan',sessionId:'a',...m});
  const a=add('a'),b=add('b');
  const prompt=text=>a.request('session/prompt',{sessionId:'a',prompt:[{type:'text',text}]});
  return {sent,calls,receive,a,b,host,prompt};
}
test('手动压缩使用当前会话的原生服务，不把命令当作提问',async()=>{
  const {prompt,receive,calls,sent,a}=setup();
  const output=[];
  a.on('notification',m=>output.push(m.params.update.content.text));
  const result=prompt(' /compact ');
  assert.equal(calls.length,0,'/compact 被误发给模型');
  const req=sent.at(-1);
  assert.equal(req.type,'compact');
  receive({sessionId:'b',type:'compacted',id:req.id,count:9});
  assert.equal(output.length,0);
  receive({type:'compacted',id:req.id,count:7});
  assert.equal((await result).stopReason,'end_turn');
  assert.match(output[0],/已压缩.*7/);
  await assert.rejects(prompt('/compact 其他内容'),{notSent:true});
  await prompt('/compactly');
  assert.equal(calls.length,1);
});
test('压缩时只顺延本会话的确认，用户停止按中断收尾',async()=>{
  const {a,b,host,prompt,sent}=setup();
  const {DshCardSession}=require('../core/dsh-card-session');
  const extend=client=>DshCardSession.prototype.ackStillAlive.call({host,client},null,5000);
  const pending=prompt('/compact');
  assert.equal(extend(a),5000);
  assert.equal(extend(b),0);
  host.plan.cancel(a);
  assert.equal((await pending).stopReason,'cancelled');
  assert.equal(sent.at(-1).type,'abortCompact');
  assert.equal(extend(a),0);
});
test('压缩服务由插件按需注入，未加载时不影响原有会话',async()=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const agent={session:{header:{}}};
  let enable,remove;
  const channel=Object.assign(new EventEmitter(),{connected:true,
    send(m,cb){this.emit('result',m);cb();}});
  install({on(){},effect(){},agents:new Map([['a',agent]]),
    inject(keys,ready){if(keys.includes('compaction'))enable=ready;}},channel);
  const request=sessionId=>new Promise(resolve=>{
    channel.once('result',resolve);
    channel.emit('message',{hub:'dsh-plan',type:'compact',sessionId,id:'test'});
  });
  assert.equal((await request('a')).count,-1);
  enable({effect(fn){remove=fn();},compaction:{compactNow(current,signal){
    assert.equal(current,agent);assert.equal(signal.aborted,false);
    return {shadowedSeqs:[1,2]};
  }}});
  assert.equal((await request('a')).count,2);
  assert.equal((await request('b')).count,-1);
  remove();
  assert.equal((await request('a')).count,-1);
});
test('计划模式只在收到本会话回执后发送任务正文，开关不发模型请求',async()=>{
  const {prompt,receive,calls,sent,a}=setup();
  const messages=[];
  a.on('notification',m=>messages.push(m.params.update.content.text));
  for(const text of ['/plan','/plan 分析代码','/plan off']){
    const pending=prompt(text);
    const req=sent.at(-1);
    assert.equal(calls.length,text==='/plan off'?1:0,'计划指令不能直接作为普通提示发给模型');
    assert.equal(req?.type,'set','必须先请求原生 DSH 切换计划模式');
    assert.equal(req.active,text!=='/plan off');
    receive({type:'receipt',id:req.id,ok:true,sessionId:'b'});
    await Promise.resolve();
    assert.equal(calls.length,text==='/plan off'?1:0);
    receive({type:'receipt',id:req.id,ok:true});
    await pending;
  }
  assert.equal(messages.length,2);
  assert.equal(calls[0].prompt[0].text,'分析代码');
  await prompt('/planet');
  assert.equal(calls[1].prompt[0].text,'/planet');
});
test('无增量日志的旧卡片也建立计划确认通道',async()=>{
  const {DshCardHost}=require('../core/dsh-card-host');
  const proc=new EventEmitter();
  let stdio;
  const host=new DshCardHost({createClient:options=>Object.assign(new EventEmitter(),{
    async start(){options.spawn('node',[],{stdio:['pipe','pipe','pipe']});}
  })});
  host.setLaunch({spawn(_cmd,_args,opts){stdio=opts.stdio;return proc;}});
  await host.ensure();
  assert.deepEqual(stdio,['pipe','pipe','pipe','ipc']);
  assert.equal(host.plan.proc,proc);
  proc.emit('disconnect');
  assert.equal(host.plan.proc,null);
});
test('命令前的空格或换行不影响计划模式，普通文本原样发送',async()=>{
  const {prompt,receive,calls,sent}=setup();
  const enter=prompt('  /plan 只分析');
  assert.equal(calls.length,0);
  assert.equal(sent[0].active,true);
  receive({type:'receipt',id:sent[0].id,ok:true});
  await enter;
  assert.equal(calls[0].prompt[0].text,'只分析');
  const leave=prompt('\r\n  /plan off');
  assert.equal(calls.length,1);
  assert.equal(sent[1].active,false);
  receive({type:'receipt',id:sent[1].id,ok:true});
  await leave;
  await prompt('  /planet');
  assert.equal(calls[1].prompt[0].text,'  /planet');
});
test('模式切换失败或停止后不把规划任务当普通任务发送',async()=>{
  const {prompt,receive,calls,sent,a}=setup();
  const p=prompt('/plan inspect');
  receive({type:'receipt',id:sent[0].id,ok:false});
  await assert.rejects(p,{message:/未确认/,notSent:true});
  const stopped=prompt('/plan test');
  await a.notify('session/cancel',{sessionId:'a'});
  receive({type:'receipt',id:sent[1].id,ok:true});
  await assert.rejects(stopped,/未确认/);
  assert.equal(calls.length,0);
});
test('退出命令不分大小写，混合任务或附件不切换、不发送、退回草稿',async()=>{
  const {a,sent,calls,receive,prompt}=setup();
  const p=prompt('/plan OFF');
  assert.equal(sent[0].active,false);
  receive({type:'receipt',id:sent[0].id,ok:true});
  await p;
  await assert.rejects(prompt('/plan off 继续执行'),{notSent:true});
  await assert.rejects(a.request('session/prompt',{sessionId:'a',prompt:[
    {type:'text',text:'/plan off'},{type:'image',data:'AA=='}
  ]}),{notSent:true});
  assert.equal(sent.length,1);
  assert.equal(calls.length,0);
});
test('原生取消只撤销本会话的计划，迟到的批准失效',async()=>{
  const {a,b,receive}=setup();
  const withdrawn=[];
  a.on('dsh-plan-cancelled',id=>withdrawn.push(id));
  b.on('dsh-plan-cancelled',()=>assert.fail('跨会话撤销'));
  receive({type:'review',id:'r',plan:'检查配置'});
  receive({type:'cancelled',id:'r',sessionId:'b'});
  assert.deepEqual(withdrawn,[]);
  receive({type:'cancelled',id:'r'});
  receive({type:'cancelled',id:'r'});
  assert.deepEqual(withdrawn,['dsh-plan:r']);
  await assert.rejects(a.respond('dsh-plan:r',{action:'accept',content:{decision:'approve'}}),/失效/);
});
test('计划卡取消不提交草稿、不批准，迟到的批准无效',async()=>{
  const {a,receive,sent}=setup();
  let request;
  a.on('request',r=>{request=r;});
  receive({type:'review',id:'dismiss',plan:'检查配置'});
  const src=require('node:fs').readFileSync(require.resolve('../renderer/codex-native-controls.js'),'utf8');
  const start=src.indexOf("button('批准执行'"), end=src.indexOf('} else if',start);
  assert.ok(start>=0 && end>start);
  const buttons=new Map();
  // 使用卡片的真实点击处理函数，把结果传给当前会话。
  const render=new Function('button','reply','feedback',src.slice(start,end));
  render((label,click)=>buttons.set(label,click),result=>a.respond(request.id,result),{value:'未提交'});
  assert.ok(buttons.has('取消'),'计划卡缺少取消入口');
  await buttons.get('取消')();
  assert.equal(sent.at(-1).decision,'cancel');
  assert.equal(sent.at(-1).feedback,undefined);
  await assert.rejects(buttons.get('批准执行')(),/失效/);
});

test('计划确认只能由原会话明确批准，讨论传回反馈，停止后迟到的批准无效',async()=>{
  const {a,b,receive,sent}=setup();
  let request;
  a.on('request',r=>{request=r;});
  const reply={action:'accept',content:{decision:'approve'}};
  for(const id of ['discuss','approve','stop']){
    receive({type:'review',id,plan:'检查配置'});
    assert.equal(request.params.message,'检查配置');
    assert.equal(request.method,'elicitation/create');
    await assert.rejects(b.respond(request.id,reply),/失效/);
    if(id==='stop'){
      await a.notify('session/cancel',{sessionId:'a'});
      await assert.rejects(a.respond(request.id,reply),/失效/);
      assert.equal(sent.at(-1).decision,'cancel');
    }else{
      await a.respond(request.id,id==='approve'?reply:{action:'accept',content:{decision:id,feedback:'先看日志'}});
      assert.equal(sent.at(-1).decision,id);
      if(id==='discuss')assert.equal(sent.at(-1).feedback,'先看日志');
    }
  }
});

test('DSH 内置编辑完成后仅重置本会话外接工具计数，子任务和统一入口本身不重置',async()=>{
  const {a,b,host}=setup();
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const hooks=new Map(),channel=Object.assign(new EventEmitter(),{
    connected:true,send(m,cb){host.plan.receive(m);cb();}
  });
  install({on(name,fn){hooks.set(name,fn);},effect(){}},channel);
  let resets=0,other=0,continued=0;
  a.tools={resetRepetition(){resets++;}};
  b.tools={resetRepetition(){other++;}};
  const run=(name,origin)=>hooks.get('tools/post-execute')(
    {name,agent:{session:{id:'a',header:{origin}}}},{isError:false},()=>++continued);
  await run('mcp__hubtools__invoke');
  await run('mcp__hubtools__discover');
  await run('edit','subagent');
  assert.equal(resets,0);
  await run('edit');
  assert.deepEqual([resets,other,continued],[1,0,4]);
});

test('目标走原生命令，运行中保持本轮，其他会话不能结束它',async()=>{
  const {prompt,receive,sent,calls,a,host}=setup();
  const run=prompt('/goal finish');
  assert.equal(calls.length,0);
  assert.equal(sent[0].type,'goal');
  const receipt={type:'goalState',id:sent[0].id,phase:'active',objective:'finish'};
  receive(receipt);
  receive({...receipt,sessionId:'b',phase:'complete'});
  assert.ok(host.plan.pending.has(receipt.id));
  receive({...receipt,phase:'complete'});
  assert.equal((await run).stopReason,'end_turn');
  assert.equal(host.plan.pending.size,0);
  assert.equal(a.sessionId,'a');
});
test('停止时目标停止，不把目标交给模型再次发送',async()=>{
  const {prompt,receive,sent,calls,a,host}=setup();
  const run=prompt('/goal resume');
  assert.equal(calls.length,0);
  receive({type:'goalState',id:sent[0].id,phase:'active',objective:'finish'});
  await a.notify('session/cancel',{sessionId:'a'});
  assert.ok(sent.some(m=>m.type==='goalStop' && m.id===sent[0].id));
  assert.ok(host.plan.pending.has(sent[0].id),'引擎尚未停下');
  const states=[];a.on('dsh-goal',g=>states.push(g));
  receive({type:'goalState',id:sent[0].id,phase:'paused',objective:'finish'});
  assert.equal(states.at(-1)?.phase,'paused');
  assert.equal((await run).stopReason,'cancelled');
  assert.equal(host.plan.pending.size,0);
});

for (const method of ['waitForTreeWork','waitForChildren']) {
test('目标恢复不自动启动，收尾等待子任务并复查父任务 '+method,async()=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={},messages=[],calls=[];
  let waits=0;
  const children={async [method](parent){
    assert.equal(this,children);
    assert.equal(parent,agent);
    return ++waits===1;
  }};
  const agent={session:{id:'a',header:{}},status:'idle'};
  let goal={phase:'active',objective:'test',activation:'disarmed'};
  const scope={effect(){},goals:{get:()=>goal},commands:{async execute(owner,line,parts,signal){
    assert.equal(owner,agent);assert.deepEqual(parts,[]);assert.equal(signal.aborted,false);
    calls.push(line);
    if(line==='/goal resume') goal.activation='armed';
    return {result:{kind:'success'}};
  }}};
  const channel=Object.assign(new EventEmitter(),{connected:true,send(m,cb){messages.push(m);cb();}});
  install({agents:new Map([['a',agent]]),effect(){},on(n,f){hooks[n]=f;},
    get(key){if(key==='subagents')return children;},
    inject(keys,fn){if(keys.includes('goals'))fn(scope);}},channel);
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const run=(id,line)=>channel.emit('message',{hub:'dsh-plan',sessionId:'a',type:'goal',id,line});
  hooks['agent/created']({agent});await tick();
  assert.equal(calls.length,0);
  run('1','/goal');await tick();assert.equal(messages.at(-1).phase,'paused');
  assert.equal(waits,0,'查看目标不等待无关子任务');
  run('2','/goal resume');await tick();assert.equal(messages.at(-1).phase,'active');
  agent.status='running';goal.phase='complete';hooks['goal/changed']({agent});await tick();
  assert.equal(messages.at(-1).phase,'active');
  agent.status='idle';hooks['agent/status']({agent,status:'idle'});await tick();
  assert.equal(messages.at(-1).phase,'complete');
  assert.equal(waits,2,'等待子任务后应复查父任务');
  assert.deepEqual(calls,['/goal','/goal resume']);
  const ipc=(type,id,extra={})=>channel.emit('message',{hub:'dsh-plan',sessionId:'a',type,id,...extra});
  scope.goals.pause=()=>{goal.phase='paused';};
  scope.goals.clear=()=>{goal=null;};
  agent.cancel=()=>{};
  goal.phase='active';agent.status='running';
  ipc('goalInspect','3');assert.equal(messages.at(-1).phase,'active');
  ipc('goalStop','3');assert.equal(messages.at(-1).phase,'active');
  agent.status='idle';hooks['agent/status']({agent});await tick();
  assert.equal(messages.at(-1).phase,'paused');
  goal.phase='active';ipc('goalInspect','4');hooks['agent/error']({agent});await tick();
  assert.equal(messages.at(-1).failed,true);
  assert.equal(messages.at(-1).phase,'paused');
  goal.phase='active';ipc('goalInspect','5');ipc('goalStop','5',{clear:true});
  assert.equal(messages.at(-1).phase,'none');
  ipc('goalInspect','6');assert.equal(messages.at(-1).phase,'unchanged');
});
}

test('普通提问中由模型创建目标，原始请求结束后等目标收尾',async()=>{
  const {prompt,receive,sent,host}=setup();
  receive({type:'goalReady'});
  const run=prompt('一直执行到完成');
  await new Promise(r=>setImmediate(r));
  assert.equal(sent.at(-1)?.type,'goalInspect');
  const id=sent.at(-1).id;
  receive({type:'goalState',id,phase:'active',objective:'test'});
  assert.ok(host.plan.pending.has(id));
  receive({type:'goalState',id,phase:'complete'});
  assert.equal((await run).stopReason,'end_turn');
});
test('DSH 没报告支持目标时，普通回复结束后不查目标，不多等',async()=>{
  const {prompt,sent}=setup();
  assert.equal((await prompt('普通问题')).stopReason,'end_turn');
  assert.ok(!sent.some(m=>m.type==='goalInspect'));
});
test('普通回复已完成，目标状态查不到时不能把它改判成失败',async()=>{
  const {prompt,receive,sent}=setup();
  receive({type:'goalReady'});
  const run=prompt('普通问题');
  await new Promise(r=>setImmediate(r));
  const {id,type}=sent.at(-1);
  assert.equal(type,'goalInspect');
  receive({type:'goalState',id,phase:'error'});
  assert.equal((await run).stopReason,'end_turn');
  assert.ok(sent.some(m=>m.type==='goalStop' && m.id===id),'可能在跑的目标仍要停下');
});
test('已接收的目标失败后退出进行中，不提示版本或未发送',async()=>{
  const {prompt,receive,sent,a}=setup();
  let state;a.on('dsh-goal',g=>state=g);
  const run=prompt('/goal test');
  const msg={type:'goalState',id:sent[0].id,objective:'test'};
  receive({...msg,phase:'active'});
  receive({...msg,phase:'paused',failed:true});
  await assert.rejects(run,e=>!e.notSent&&!/版本/.test(e.message));
  assert.equal(state.phase,'paused');
});
test('忙时目标命令明确退回草稿',async()=>{
  const {DshCardSession}=require('../core/dsh-card-session');
  const member=Object.assign(Object.create(DshCardSession.prototype),{active:{id:'busy'},runtime:{connection:'connected'},receipts:new Map(),start:async()=>{}});
  for(const text of ['/goal test','/goal edit test'])
    await assert.rejects(member.send(text),e=>e.notSent===true);
});

test('目标完成回执抢先到达，最后两个正文块都收到才允许下一轮',async()=>{
  const {prompt,receive,sent,a,host}=setup();
  const run=prompt('/goal test');
  const id=sent[0].id;
  receive({type:'goalState',id,phase:'active'});
  receive({type:'goalState',id,phase:'complete',tail:{messageId:'last',count:2}});
  const chunk=messageId=>a.emit('notification',{method:'session/update',params:{sessionId:'a',
    update:{sessionUpdate:'agent_message_chunk',messageId,content:{type:'text',text:'正文'}}}});
  chunk('other');chunk('last');
  assert.ok(host.plan.pending.has(id));
  chunk('last');
  assert.equal((await run).stopReason,'end_turn');
  assert.equal(host.plan.pending.size,0);
});
test('运行中的目标受阻、暂停或清除，排队消息均等待用户确认',async()=>{
  for (const phase of ['blocked','paused','none']){
    const {prompt,receive,sent}=setup();
    const run=prompt('/goal test'),id=sent[0].id;
    receive({type:'goalState',id,phase:'active'});
    receive({type:'goalState',id,phase});
    assert.equal((await run).stopReason,'cancelled');
  }
});
test('旧会话不能给新成员发目标，连接断开释放目标等待',async()=>{
  const {prompt,receive,sent,a,host}=setup();
  const run=prompt('/goal test');
  receive({type:'goalState',id:sent[0].id,phase:'active'});
  host.plan.close();
  await assert.rejects(run,/未确认/);
  assert.equal(host.plan.pending.size,0);
  host.members.delete('a');
  await assert.rejects(prompt('/goal stale'),e=>e.notSent===true);
  assert.equal(a.listenerCount('notification'),0);
});

test('末段正文缺失仍保留暂停回执，不误放队列',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {prompt,receive,sent,a}=setup();
  let state;a.on('dsh-goal',g=>state=g);
  const run=prompt('/goal test'),id=sent[0].id;
  receive({type:'goalState',id,phase:'active'});
  receive({type:'goalState',id,phase:'paused',tail:{messageId:'lost',count:1}});
  t.mock.timers.tick(5001);
  assert.equal((await run).stopReason,'cancelled');
  assert.equal(state.phase,'paused');
});
