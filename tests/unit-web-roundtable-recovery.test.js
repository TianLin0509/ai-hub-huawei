'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWebRoundtable, ensureScript } = require('../main/web-page-agent');

const request = { tableId:'roundtable', jobId:'first' };
const get = state => state.tables[0].rounds[0].jobs[0];
function fixture(t, pageFor, patch={}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'web-read-'));
  const job = { id:'first', member:'gemini', status:'attention', prompt:'你是什么模型？',
    phase:'attempted', baseline:{count:0,userCount:0}, text:'已读回的内容', url:'https://gemini.google.com/app' };
  Object.assign(job,patch);
  const table = { id:'roundtable', captain:'gemini', members:['gemini'], rounds:[{id:'one',kind:'ask',fresh:true,jobs:[job]}] };
  fs.writeFileSync(path.join(dataDir,'web-roundtables.json'),JSON.stringify({tables:[table]}));
  const changes = [];
  const manager = createWebRoundtable({dataDir,web:{state:()=>({items:[{id:'gemini',site:'gemini'}]}),pageFor},
    onChanged:s=>changes.push(get(s))});
  t.after(()=>{manager.dispose();fs.rmSync(dataDir,{recursive:true,force:true});});
  return {manager,changes};
}

test('manual adoption keeps the question, skips only this round and supplies the verified text to the next prompt',async t=>{
  let opens=0;
  const {manager}=fixture(t,async()=>{ opens++;throw new Error('unexpected navigation'); },{requestId:'v1',updatedAt:10});
  const snapshot=()=>{const {revision,status,updatedAt}=get(manager.state());return {...request,revision,status,updatedAt};};
  const first=snapshot();
  assert.equal((await manager.rereadJob({...request,preview:true})).reason,'missing');
  const manualText='我已核对这一轮回答\n应先看样本。';
  for(const bad of ['  ',123,'文'.repeat(200001)])assert.throws(()=>manager.accept({...first,manualText:bad}),/正文/);
  for(const patch of [{revision:'old'},{status:'done'},{updatedAt:11}])
    assert.throws(()=>manager.accept({...first,manualText,...patch}),/变化/);
  manager.skip(request);
  assert.throws(()=>manager.accept({...first,manualText}),/变化/);
  const summary=()=>manager.previewPrompts({tableId:request.tableId,kind:'summary'});
  assert.throws(summary,/没有完整/);
  const active=snapshot(),saved=manager.accept({...active,manualText:'  '+manualText+'  '});
  assert.equal(get(saved).text,manualText);
  assert.equal(get(saved).status,'done');
  assert.deepEqual(saved.tables[0].members,['gemini']);
  assert.ok(summary().prompts[0].prompt.includes(manualText));
  assert.ok(!summary().prompts[0].prompt.includes('已读回的内容'));
  assert.throws(()=>manager.accept({...active,manualText:'重复覆盖'}),/变化/);
  assert.equal(opens,0);
});

test('a fast page rejection still announces progress first, keeps existing text and does not resend',async t=>{
  const calls=[];
  const {manager,changes}=fixture(t,async()=>({wc:{
    executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{
      if (code.startsWith('typeof')) return true;
      calls.push(code);
      return {ok:false,code:'NOT_OWNED',error:'提问不属于本轮'};
    }
  }}));
  const pending=manager.rereadJob(request);
  assert.equal(changes[0].reextracting,true);
  await assert.rejects(manager.rereadJob(request),/还在进行/);
  const result=await pending;
  assert.equal(result.ok,false);
  assert.match(result.error,/提问不属于本轮/);
  const job=get(result);
  assert.equal(job.reextracting,false);
  assert.equal(job.recoveryRequired,true);
  assert.equal(job.text,'已读回的内容');
  assert.match(job.error,/提问不属于本轮/);
  assert.equal(calls.length,1);
  assert.match(calls[0],/YZ_REREAD/);
  assert.throws(()=>manager.resendJob(request),/为免重复/);
});
for (const url of ['','https://gemini.google.com/app']) test('retry refuses changed chat with '+(url?'known':'missing')+' initial URL',async t=>{
  const calls=[];
  let options;
  const {manager}=fixture(t,async (_,opts)=>{
    options=opts;
    return {wc:{executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{
      if (code.startsWith('typeof')) return true;
      calls.push(JSON.parse(code.slice('__hubLiteShim.call('.length,-1)));
      return {ok:true,url:'https://gemini.google.com/app/another'};
    }}};
  },{phase:'not_sent',status:'error',url});
  manager.resendJob(request);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(options,{});
  assert.deepEqual(calls.map(c=>c.type),['YZ_PREPARE']);
  assert.deepEqual(calls[0].stale,['你是什么模型？']);
  assert.deepEqual(calls[0].target,{url,fresh:!url});
  assert.match(get(manager.state()).error,/对话已切换/);
});
for (const result of ['resume','stop','skip','draft','changed']) test('original site returns before first send: '+result, async t=>{
  let finish, waiting;
  const calls=[], url='https://gemini.google.com/app';
  const {manager}=fixture(t,async (_,opts,observer)=>{
    waiting=observer;
    observer.onWait();
    await new Promise(resolve=>{finish=resolve;});
    if(observer.cancelled()) throw new Error('late cancellation');
    return {restoredUrl:url,wc:{isDestroyed:()=>false,executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{
      if (code.startsWith('typeof')) return true;
      const msg=JSON.parse(code.slice('__hubLiteShim.call('.length,-1));
      calls.push(msg);
      if(result==='draft')return {ok:false,code:'PAGE_DRAFT',error:'保留草稿'};
      return {ok:true,baseline:{url},fresh:true,url:result==='changed'?url+'/other':url};
    }}};
  },{phase:'not_sent',status:'error',url:''});
  manager.resendJob(request);
  assert.match(get(manager.state()).statusText,/等待放行/);
  assert.equal(calls.length,0);
  if (result==='stop'||result==='skip') await manager[result](request);
  finish();
  await new Promise(resolve=>setImmediate(resolve));
  const job=get(manager.state());
  if(result==='stop'||result==='skip'){
    assert.equal(waiting.cancelled(),true);
    assert.equal(job.status,result==='stop'?'stopped':'skipped');
    assert.equal(calls.length,0);
  }else{
    assert.deepEqual(calls[0].stale,[]);
    assert.equal(calls[0].target.url,url);
    assert.deepEqual(calls.map(m=>m.type),result==='resume'?['YZ_PREPARE','YZ_SEND']:['YZ_PREPARE']);
    assert.equal(job.status,result==='resume'?'unconfirmed':'error');
    if(result==='resume')assert.throws(()=>manager.resendJob(request),/进行/);
  }
});
test('skip while acquiring a page releases the late page without reading it',async t=>{
  let resolve, releases=0;
  const promise=new Promise(done=>{resolve=done;});
  const {manager}=fixture(t,()=>promise);
  const pending=manager.rereadJob(request);
  manager.skip(request);
  resolve({wc:{release(){releases++;}}});
  assert.equal(get(await pending).status,'skipped');
  assert.equal(releases,1);
});
test('manual copy is an explicit operation and ignores attempts to bypass ownership',async t=>{
  const {manager}=fixture(t,async()=>({wc:{executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{
    if (code.startsWith('typeof')) return true;
    assert.match(code,/"copyAnswer":true/);
    return {ok:true,copied:'选区内容'};
  }}}));
  await assert.rejects(manager.rereadJob({...request,copyAnswer:true,force:true}),/无法核对/);
  const job=get(await manager.rereadJob({...request,copyAnswer:true}));
  assert.equal(job.text,'选区内容');
  assert.equal(job.status,'done');
});
test('vendor integration parses and is installed inside the isolated world',async ()=>{
  let injected='';
  await ensureScript({executeJavaScriptInIsolatedWorld:async (_, [{code}])=>{injected=code;return false;}});
  new (require('node:vm').Script)(injected);
  assert.ok(injected.indexOf('function adapt(job)') > injected.indexOf('function inspect(job'));
  assert.ok(injected.indexOf('function adapt(job)') < injected.lastIndexOf('globalThis.__yuanzhuoLite='));
});
