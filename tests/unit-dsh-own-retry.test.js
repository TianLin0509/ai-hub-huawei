'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { dshOwnRoute } = require('../core/company-model-proxy');
const opts = { model:'probe', baseURL:'http://127.0.0.1:1/v1' };

test('同一步出字后断开也重试，先通知界面保留半句', async () => {
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={},agent={},signal=new AbortController().signal;
  const policy=dshOwnRoute({...opts,interactiveCard:true}).providerConfig.retryPolicy;
  const events=[];
  guardTransportRetry({on(name,fn){hooks[name]=fn;},emit(name,payload){events.push([name,payload.attemptId]);}},'direct',async()=>{});
  const frame=f=>hooks['agent/assistant-stream']({agent,frame:f});
  for(const count of [1,4]){
    frame({type:'start',attemptId:count});
    for(let i=0;i<count;i++)frame({type:'chunk',chunk:{type:'text-delta',text:'部分回复'}});
    const failure={code:'TRANSPORT',message:'terminated'};
    const payload={agent,turn:count,step:1,config:{provider:'direct'},signal,reason:{kind:'error',failure}};
    // Native recovery may consume the failure without ever invoking the next listener.
    const action=policy.maxRetries>0 && policy.retryableCodes.includes(failure.code)
      ? {kind:'retry'} : await hooks['agent/request-finish'](payload,()=>undefined);
    assert.deepEqual(action,{kind:'retry'});
    assert.deepEqual(events.at(-1),['hub/dsh-regenerating',count]);
  }
});

test('自有接口卡片只交给 DSH 重试连接失败，终端保持原策略', () => {
  assert.deepEqual(dshOwnRoute({...opts,interactiveCard:true}).providerConfig.retryPolicy,
    {mode:'normal', maxRetries:0});
  assert.deepEqual(dshOwnRoute(opts).providerConfig.retryPolicy,{mode:'normal',maxRetries:1});
});

test('两代 DSH 在停止和 4xx 后都不能进入重试', async () => {
  const {guardTransportRetry} = await import('../core/dsh-plan-plugin.mjs');
  const hooks = {}, waits=[];
  guardTransportRetry({on(name,fn,options){hooks[name]=fn;if(name.includes('request'))assert.ok(options.prepend);}},'direct',async ms=>waits.push(ms));
  for (const legacy of [true,false]) {
    const agent={}, other={}, abort=new AbortController();
    let turn=1, step=1; waits.length=0;
    const emit=frame=>hooks['agent/assistant-stream']({agent,frame});
    const request=(extra={},subject=agent)=>{
      const failure={code:'TRANSPORT',message:'connection closed',...extra};
      const event=legacy?{provider:'direct',failure}:{config:{provider:'direct'},reason:{failure}};
      return hooks[legacy?'agent/request-error':'agent/request-finish'](
        {...event,turn,step,agent:subject,signal:abort.signal},()=>true);
    };
    emit({type:'start'});
    const timeout = {code:'TIMEOUT',message:'Connect Timeout Error'};
    assert.deepEqual(await request(timeout),{kind:'retry'});
    assert.deepEqual(await request({...timeout,message:'UND_ERR_CONNECT_TIMEOUT'}),{kind:'retry'});
    assert.deepEqual(await request({...timeout,message:'Request timed out.'}),undefined);
    assert.deepEqual(await request({...timeout,status:408}),undefined);
    assert.deepEqual(await request(),{kind:'retry'});
    assert.deepEqual(await request(),undefined);
    assert.equal(waits.length,3);
    waits.forEach((ms,i)=>assert.ok(ms>=450*2**i && ms<=550*2**i));
    step++;
    assert.deepEqual(await request({status:408}),undefined);
    assert.deepEqual(await request({message:'404 connection failed'}),undefined);
    emit({chunk:{type:'text-delta',text:'部分回复'}});
    assert.deepEqual(await request(timeout),undefined);
    assert.deepEqual(await request(),{kind:'retry'});
    assert.deepEqual(await request({},other),{kind:'retry'});
    emit({type:'start'});
    assert.deepEqual(await request(),{kind:'retry'});
    turn++;
    assert.deepEqual(await request(),{kind:'retry'});
    abort.abort();
    assert.deepEqual(await request(timeout),undefined);
    assert.deepEqual(await request(),undefined);
  }
});

test('代理线路首包前不叠加重试，出字后同一步断线才恢复',async()=>{
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={},agent={};
  guardTransportRetry({on(k,f){hooks[k]=f;}},'proxy',async()=>{},true);
  const check=(step,extra={})=>hooks['agent/request-error']({provider:'proxy',agent,turn:1,step,
    failure:{code:'TRANSPORT',message:'connection interrupted',...extra}},()=>null);
  assert.equal(await check(1),null);
  assert.equal(await check(1,{code:'RATE_LIMIT',status:429}),null);
  assert.equal(await check(1,{code:'SERVER',status:503}),null);
  const frame=f=>hooks['agent/assistant-stream']({agent,frame:f});
  frame({type:'start',attemptId:1,turn:1,step:1});frame({chunk:{type:'text-delta',text:'文字'}});
  assert.equal(await check(2),null);
  assert.equal(await check(1,{status:401}),undefined);
  assert.equal(await check(1,{message:'request timeout'}),undefined);
  assert.deepEqual(await check(1),{kind:'retry'});
  frame({type:'start',attemptId:2});
  assert.deepEqual(await check(1),{kind:'retry'});
  assert.equal(await check(2),null);
});

test('自有接口限流和服务故障重试，等待可停止，其他客户端错误不重发', async()=>{
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={},delays=[], agent={}, stop=new AbortController();
  guardTransportRetry({on(k,f){hooks[k]=f;}},'own',async(ms,_,{signal})=>{
    delays.push(ms);
    if(signal===stop.signal)stop.abort();
  });
  const send=(step,code,status,extra={},signal=new AbortController().signal)=>
    hooks['agent/request-finish']({agent,turn:1,step,config:{provider:'own'},signal,
      reason:{failure:{code,status,message:'internal',...extra}}},()=>null);
  assert.deepEqual(await send(1,'RATE_LIMIT',429,{providerRetryAfterMs:2000}),{kind:'retry'});
  assert.deepEqual(delays,[2000]);
  assert.deepEqual(await send(1,'SERVER',500),{kind:'retry'});
  assert.ok(delays[1]>=900 && delays[1]<=1100);
  assert.deepEqual(await send(1,'TRANSPORT',undefined),{kind:'retry'});
  assert.ok(delays[2]>=1800 && delays[2]<=2200);
  // The retry budget belongs to the current model step. Check it before advancing.
  assert.equal(await send(1,'RATE_LIMIT',429),undefined);
  assert.equal(delays.length,3);
  assert.deepEqual(await send(2,'SERVER',503,{},stop.signal),undefined);
  assert.ok(stop.signal.aborted);
  for(const status of [400,401,403,408]){
    assert.notEqual((await send(3,'SERVER',status))?.kind,'retry');
  }
  assert.equal(await send(4,'SERVER',503,{providerRetryAfterMs:10001}),undefined);
  assert.equal(delays.length,4);
  assert.deepEqual(await send(4,'SERVER',500,{providerRetryAfterMs:10000}),{kind:'retry'});
  assert.equal(delays.at(-1),10000);
});

test('等待重试期间点停止：不再发出新请求',async()=>{
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={}, abort=new AbortController();
  guardTransportRetry({on(name,fn){hooks[name]=fn;}},'direct');
  const pending=hooks['agent/request-finish']({agent:{},turn:1,step:1,config:{provider:'direct'},
    signal:abort.signal,reason:{kind:'error',failure:{code:'TRANSPORT',message:'terminated'}}},()=>assert.fail());
  abort.abort();
  assert.equal(await pending,undefined);
});

test('提问模块初始化异常时，自有接口仍能重试首次连接失败',async t=>{
  const {apply}=await import('../core/dsh-plan-plugin.mjs');
  const fs=require('node:fs'),path=require('node:path');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'dsh-broken-ask-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const mod=path.join(root,'node_modules','@deepseek-ai','dsh-tool-ask-user');
  fs.mkdirSync(mod,{recursive:true});
  fs.writeFileSync(path.join(mod,'index.js'),'throw null;');
  if (!process.send) {
    process.send=()=>{};
    t.after(()=>{delete process.send;});
  }
  const hooks={};
  await apply({on(name,fn){hooks[name]=fn;},inject(){}},
    {retryProvider:'direct',dshEntry:path.join(root,'bin.js')});
  assert.deepEqual(await hooks['agent/request-error']({agent:{},provider:'direct',
    failure:{code:'TRANSPORT',message:'connection closed'}}),{kind:'retry'});
});

test('限流按服务端要求等待至 60 秒，仍限三次，超限告知秒数，取消不再重试', async () => {
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={}, delays=[], notices=[], agent={id:'card'};
  const stop=new AbortController();
  guardTransportRetry({on(k,f){hooks[k]=f;}},'own',async(ms,_,{signal})=>{
    delays.push(ms);
    if (signal===stop.signal) stop.abort();
  },false,(_,seconds,waiting)=>notices.push([seconds,waiting]));
  const send=(turn,ms,signal=new AbortController().signal)=>hooks['agent/request-finish']({
    agent,turn,step:1,provider:'own',signal,
    reason:{failure:{code:'RATE_LIMIT',status:429,providerRetryAfterMs:ms}}
  },()=>null);
  for(const ms of [15000,30000,60000]) assert.deepEqual(await send(1,ms),{kind:'retry'});
  assert.equal(await send(1,15000),undefined);
  assert.deepEqual(delays,[15000,30000,60000]);
  assert.deepEqual(notices.slice(0,2),[[15,true],[0,false]]);
  assert.equal(await send(2,60001),undefined);
  assert.deepEqual(notices.at(-1),[61,false]);
  assert.equal(await send(3,30000,stop.signal),undefined);
  assert.deepEqual(notices.at(-1),[0,false]);
  assert.equal(delays.length,4);
});
