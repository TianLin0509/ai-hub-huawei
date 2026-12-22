'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createWebRoundtable}=require('../main/web-page-agent');
for (const mode of ['silent','reload','foreign','empty','partial','gate']) test('reread reaches a terminal result: '+mode,async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'reread-end-'));
  const job={id:'j',member:'m',phase:'attempted',status:'attention',baseline:{},text:'保留原文',prompt:'你是什么模型？'};
  fs.writeFileSync(path.join(dataDir,'web-roundtables.json'),JSON.stringify({tables:[{id:'t',members:['m'],rounds:[{kind:'ask',jobs:[job]}]}]}));
  let poll, now=10, id;
  t.mock.method(global,'setInterval',fn=>{poll=fn;return {unref(){}};});
  const wc={isDestroyed:()=>false,
    getURL:()=>mode==='gate'?'http://114.114.114.114:9421/proxycontrolwarn/warning.html':'https://gemini.google.com/app',executeJavaScriptInIsolatedWorld:async(_,[{code}])=>{
    assert.notEqual(mode,'gate');
    assert.ok(!code.includes('YZ_SEND'));
    if(code.includes('.drain()')){
      if(mode==='partial' && now===1000)return [{requestId:id,type:'YZ_EVENT',sequence:1,status:'streaming',text:'已读到一半'}];
      if(mode==='reload')return null;
      if(mode==='foreign')return [{requestId:'old',type:'YZ_EVENT',sequence:1,status:'done',text:'不能串入'}];
      if(mode==='empty')return [{requestId:id,type:'YZ_EVENT',sequence:1,status:'done',text:''}];
      return [];
    }
    if(code.startsWith('typeof'))return true;
    const msg=JSON.parse(code.slice('__hubLiteShim.call('.length,-1));
    id=msg.requestId;
    return {ok:true,active:true};
  }};
  const rt=createWebRoundtable({dataDir,now:()=>now,web:{state:()=>({items:[{id:'m',site:'gemini'}]}),pageFor:async()=>({wc})}});
  t.after(()=>{rt.dispose();fs.rmSync(dataDir,{recursive:true,force:true});});
  await rt.rereadJob({tableId:'t',jobId:'j'});
  for(const ms of [1000,121000,125000,1801000]){
    now=ms;poll();await new Promise(r=>setImmediate(r));
  }
  const read=rt.list().tables[0].rounds[0].jobs[0];
  assert.equal(read.status,'attention');
  assert.ok(read.error);
  if(mode==='gate')assert.match(read.error,/2 分钟/);
  assert.equal(read.text,mode==='partial'?'已读到一半':'保留原文');
  assert.doesNotMatch(read.statusText,/正在/);
});

for(const mode of ['late history','empty question','missing question','permanent mismatch','stopped','ordinary reread','other error']){
  test('history after release: '+mode,async t=>{
    const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'reread-history-'));
    const url='https://gemini.google.com/app/abc';
    const job={id:'job',member:'page',phase:'attempted',status:'attention',baseline:{},url,text:'已读到的部分',prompt:'继续'};
    fs.writeFileSync(path.join(dataDir,'web-roundtables.json'),JSON.stringify({tables:[{id:'table',members:['page'],rounds:[{kind:'ask',jobs:[job]}]}]}));
    let clock=0,poll,current=mode==='ordinary reread'?url:'http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    const attempts=[],commands=[];
    let finished;
    t.mock.method(global,'setInterval',(fn,ms)=>{assert.equal(ms,1000);poll=fn;return {unref(){}};});
    const wc={getURL:()=>current,isDestroyed:()=>false,isLoading:()=>false,
      executeJavaScriptInIsolatedWorld:async(_,[{code}])=>{
        if(code.includes('.drain()'))return finished?[finished]:[];
        if(code.startsWith('typeof'))return true;
        const msg=JSON.parse(code.slice('__hubLiteShim.call('.length,-1));
        commands.push(msg.type);
        if(msg.type==='YZ_STOP')return {ok:true};
        attempts.push(clock);
        if(mode==='other error')return {ok:false,error:'原网页已切换对话'};
        if(clock<5000 || mode==='permanent mismatch'){
          if(mode==='empty question')return {ok:false,question:'',error:'提问为空'};
          if(mode==='missing question')return {ok:false,error:'网页里还没有提问，无法读取回答。'};
          return {ok:false,code:'NOT_OWNED',question:'上轮提问',error:'网页最新提问不属于本轮'};
        }
        finished={requestId:msg.requestId,type:'YZ_EVENT',status:'done',sequence:1,text:'已读到的部分和余下回答'};
        return {ok:true};
      }};
    const rt=createWebRoundtable({dataDir,now:()=>clock,
      web:{state:()=>({items:[{id:'page',site:'gemini'}]}),pageFor:async()=>({wc})}});
    t.after(()=>{rt.dispose();fs.rmSync(dataDir,{recursive:true,force:true});});
    const args={tableId:'table',jobId:'job'};
    const status=()=>rt.list().tables[0].rounds[0].jobs[0];
    const step=async ms=>{clock=ms;poll();await new Promise(setImmediate);};
    await rt.rereadJob(args);
    if(mode==='ordinary reread'){
      assert.equal(status().status,'attention');
      assert.deepEqual(attempts,[0]);return;
    }
    assert.deepEqual(attempts,[]);
    current=url;
    await step(0);
    if(mode==='other error'){
      assert.equal(status().status,'attention');
      assert.deepEqual(attempts,[0]);return;
    }
    assert.equal(status().status,'sent');
    assert.equal(status().text,'已读到的部分');
    if(mode==='stopped'){
      await rt.stop(args);
      assert.equal(status().status,'stopped');
      assert.deepEqual(attempts,[0]);assert.ok(!commands.includes('YZ_SEND'));return;
    }
    const end=mode==='permanent mismatch'?15000:5000;
    for(let ms=1000;ms<=end;ms+=1000){
      await step(ms);
      if(ms<end)assert.equal(status().status,'sent');
    }
    assert.deepEqual(attempts,Array.from({length:1+end/1000},(_,i)=>i*1000));
    if(mode==='permanent mismatch'){
      assert.equal(status().status,'attention');
      assert.match(status().error,/网页最新提问不属于本轮/);
      assert.equal(status().text,'已读到的部分');
    }else{
      await step(end+1000);
      assert.equal(status().status,'done');
      assert.equal(status().text,'已读到的部分和余下回答');
    }
    assert.ok(commands.every(type=>type==='YZ_REREAD'));
  });
}
