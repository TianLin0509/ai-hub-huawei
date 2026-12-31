'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {CodexToolApprovals}=require('../core/codex-session-tools');

function fixture(){
  const upstream={},definition={};
  let turn='turn';
  const gateway={
    refresh(){},
    describeInvocation(input){
      if(input?.server!=='one'||input.tool!=='A')return null;
      return {upstream,definition,connect:false,card:{title:'one / A',kind:'execute',rawInput:input.args,remember:true}};
    }
  };
  const policy=new CodexToolApprovals(gateway,()=>turn);
  const args={path:'first'};
  const msg={id:1,method:'mcpServer/elicitation/request',params:{serverName:'hubtools',threadId:'thread',turnId:turn,
    _meta:{tool_name:'invoke',tool_params:{server:'one',tool:'A',args}}}};
  const intent=gateway.describeInvocation(msg.params._meta.tool_params);
  return {policy,msg,intent,change:()=>{turn='other';}};
}

test('刷新工具配置失败时拒绝调用，不留下可执行授权',()=>{
  const {policy,msg,intent}=fixture();
  policy.gateway.refresh=()=>{throw Error('read');};
  assert.deepEqual(policy.inspect(msg),{reject:true});
  assert.equal(policy.waiting.size,0);
  assert.equal(policy.consume(intent),false);
});
test('完全放行仍须确认变更启动，收紧权限后未消费的放行失效',async()=>{
  const {policy,msg,intent}=fixture();
  let full=true;
  policy.fullAccess=()=>full;
  assert.equal(policy.inspect(msg).approved,true);
  await policy.respond(msg.id,'allow',()=>{});
  full=false;
  assert.equal(policy.consume(intent),false);
  full=true;
  policy.gateway.describeInvocation=()=>({...intent,connect:true,definition:undefined,
    card:{title:'changed',kind:'execute',forceConfirmation:true}});
  const review=policy.inspect(msg);
  assert.equal(review.approved,false);
  assert.ok(!review.request.params.options.some(o=>o.optionId==='always'));
  await policy.respond(msg.id,'deny',r=>assert.equal(r.action,'decline'));
  assert.equal(policy.consume(policy.gateway.describeInvocation()),false);
});

test('Codex 只批准同一轮、同一服务与工具定义、同一参数的调用一次',async()=>{
  const {policy,msg,intent}=fixture();
  const {request}=policy.inspect(msg);
  assert.equal(request.params.toolCall.title,'one / A');
  assert.deepEqual(request.params.toolCall.rawInput,{path:'first'});
  assert.equal(policy.consume(intent),false);
  await policy.respond(1,'allow',result=>assert.equal(result.action,'accept'));
  assert.equal(policy.consume({...intent,upstream:{}}),false);
  assert.equal(policy.consume({...intent,definition:{}}),false);
  assert.equal(policy.consume({...intent,card:{rawInput:{path:'other'}}}),false);
  assert.equal(policy.consume(intent),true);
  assert.equal(policy.consume(intent),false);
});

test('Codex 拒绝、超时、取消、切轮、答复失败都不执行',async()=>{
  for(const reason of ['deny','timeout','cancel','turn','error']){
    const {policy,msg,intent,change}=fixture();
    policy.inspect(msg);
    if(reason==='timeout')policy.waiting.get(1).until=0;
    if(reason==='error'){
      await assert.rejects(policy.respond(1,'allow',async()=>{throw Error('disconnected');}));
    } else {
      await policy.respond(1,reason==='deny'?'deny':'always',result=>
        assert.equal(result.action,['deny','timeout'].includes(reason)?'decline':'accept'));
      if(reason==='cancel')policy.clear();
      if(reason==='turn')change();
    }
    assert.equal(policy.consume(intent),false,reason);
  }
});

test('完全放行不依赖 Codex 审批回执，变更启动仍须逐次同意',async()=>{
  const {policy,change}=fixture();
  let full=true,request;
  const resolved=[];
  policy.fullAccess=()=>full;
  policy.configureFullAccess(r=>(request=r,true),id=>resolved.push(id));
  const ask=(signal=new AbortController().signal)=>policy.gateway.authorize({title:'changed',forceConfirmation:true,signal});
  assert.equal(policy.gateway.consumeApproval,null);
  assert.equal(policy.gateway.authorize({signal:new AbortController().signal}),true);
  assert.equal(request,undefined);
  for(const choice of ['deny','always','allow','abort','clear','timeout','change']){
    if(choice==='timeout')policy.timeout=5;
    const controller=new AbortController();
    const result=ask(controller.signal);
    assert.deepEqual(request.params.options.map(o=>o.optionId),['allow','deny']);
    if(choice==='abort')controller.abort();
    else if(choice==='clear')policy.clear();
    else if(choice!=='timeout'){
      if(choice==='change')change();
      await policy.respond(request.id,choice==='change'?'allow':choice,()=>assert.fail());
    }
    assert.equal(await result,choice==='allow',choice);
    assert.equal(resolved.at(-1),request.id);
  }
  full=false;
  assert.equal(policy.gateway.authorize({signal:new AbortController().signal}),false);
});

test('Codex 不识别的授权不能套用，其他 MCP 仍走原生交互',()=>{
  const {policy,msg}=fixture();
  assert.equal(policy.inspect({...msg,params:{...msg.params,serverName:'other'}}),null);
  assert.equal(policy.inspect({...msg,params:{...msg.params,_meta:{}}}).reject,true);
  assert.equal(policy.inspect({...msg,params:{...msg.params,turnId:'old'}}).reject,true);
  assert.equal(policy.waiting.size,0);
});
