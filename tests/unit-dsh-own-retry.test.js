'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { dshOwnRoute } = require('../core/company-model-proxy');
const opts = { model:'probe', baseURL:'http://127.0.0.1:1/v1' };

test('内置重试先收到错误时，显示过的半句不能被第二次请求替换', async () => {
  const {guardTransportRetry}=await import('../core/dsh-plan-plugin.mjs');
  const hooks={},agent={},signal=new AbortController().signal;
  const policy=dshOwnRoute({...opts,interactiveCard:true}).providerConfig.retryPolicy;
  guardTransportRetry({on(name,fn){hooks[name]=fn;}},'direct',async()=>assert.fail('unexpected retry'));
  const frame=f=>hooks['agent/assistant-stream']({agent,frame:f});
  for(const count of [1,4]){
    frame({type:'start'});
    for(let i=0;i<count;i++)frame({type:'chunk',chunk:{type:'text-delta',text:'部分回复'}});
    const failure={code:'TRANSPORT',message:'terminated'};
    const payload={agent,turn:count,step:1,config:{provider:'direct'},signal,reason:{kind:'error',failure}};
    // Native recovery may consume the failure without ever invoking the next listener.
    const action=policy.maxRetries>0 && policy.retryableCodes.includes(failure.code)
      ? {kind:'retry'} : await hooks['agent/request-finish'](payload,()=>undefined);
    assert.equal(action,undefined);
  }
});

test('自有接口卡片只交给 DSH 重试连接失败，终端保持原策略', () => {
  assert.deepEqual(dshOwnRoute({...opts,interactiveCard:true}).providerConfig.retryPolicy,
    {mode:'normal', maxRetries:0});
  assert.deepEqual(dshOwnRoute(opts).providerConfig.retryPolicy,{mode:'normal',maxRetries:1});
});

test('两代 DSH 在正文开始、停止和 4xx 后都不能进入重试', async () => {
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
    assert.deepEqual(await request(),undefined);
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
