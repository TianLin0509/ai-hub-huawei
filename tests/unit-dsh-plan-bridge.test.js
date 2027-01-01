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
