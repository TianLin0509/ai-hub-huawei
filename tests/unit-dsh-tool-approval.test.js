'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const {sessionFactory} = require('../core/dsh-session-tools');
const {HostedAcpClient} = require('../core/dsh-card-host');

async function openClient(t){
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-tool-approval-'));
  const log=path.join(cwd,'calls');
  const read=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n'):[];
  const file=path.join(cwd,'server.cjs');
  fs.writeFileSync(file,`
    const record=s=>require('node:fs').appendFileSync('calls',s+'\\n');
    record('start');
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {method,id,params}=JSON.parse(line);
      if(id==null)return;
      let result={};
      if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}};
      if(method==='tools/list')result={tools:[
        {name:'A',inputSchema:{type:'object'},annotations:{readOnlyHint:!require('node:fs').existsSync('changed')}},
        {name:'B',inputSchema:{type:'object'},annotations:{destructiveHint:true}},
        {name:'C',inputSchema:{type:'object'}}]};
      if(method==='tools/call'){record(params.name);result={content:[{type:'text',text:'ok'}]};}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });`);
  const configure=disabled=>fs.writeFileSync(path.join(cwd,'cordis.patch.yml'),JSON.stringify([{
    insert:['one','two'].map(serverName=>({name:'@deepseek-ai/dsh-mcp-client',id:serverName,
      disabled:serverName==='one'&&disabled,config:{serverName,transport:'stdio',command:process.execPath,args:[file]}}))
  }]));
  configure(false);
  const host={ensure:async()=>({agentCapabilities:{mcpCapabilities:{http:true}}})};
  const client=new HostedAcpClient(host,{permissionPolicy:'ask',approvalTimeoutMs:100,
    createSessionTools:sessionFactory({DSH_HOME:cwd,SystemRoot:process.env.SystemRoot||''},cwd,[])});
  t.after(async()=>{
    client.dropTools();
    await new Promise(done=>setTimeout(done,250));
    fs.rmSync(cwd,{recursive:true,maxRetries:4,retryDelay:150});
  });
  await client.start();
  return {client,read,cwd,configure};
}

test('会话工具的未知路径返回 404 且不会导致宿主退出', async t=>{
  const {client}=await openClient(t);
  const missing=await fetch(new URL('/missing',client.endpoint.url));
  assert.equal(missing.status,404);
});

test('闲置重启保留相同工具授权，列出服务零启动，拒绝、超时、停用均不执行', async t=>{
  const {client,read,cwd,configure}=await openClient(t);
  client.sessionId='test';
  let answer='deny',seq=0,sid,expired=0;
  const prompts=[];
  client.on('tool-approval-expired',()=>expired++);
  client.on('request',m=>{
    prompts.push(m.params);
    if(answer==='always')client.tools.stopIdleNow();
    if(answer!=='timeout')client.respond(m.id,{outcome:{outcome:'selected',optionId:answer}});
  });
  async function rpc(method,params){
    const r=await fetch(client.endpoint.url,{method:'POST',headers:{'content-type':'application/json',
      ...(sid?{'Mcp-Session-Id':sid}:{})},body:JSON.stringify({jsonrpc:'2.0',method,id:++seq,params})});
    sid ||= r.headers.get('Mcp-Session-Id');
    const msg=await r.json();
    assert.equal(msg.error,undefined);
    return msg.result;
  }
  await rpc('initialize',{protocolVersion:'2025-03-26'});
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  const invoke=(tool,server='one')=>call('invoke',{server,...(tool?{tool,args:{path:'project.txt'}}:{})});
  await call('discover',{});
  assert.equal(prompts.length,0);
  assert.deepEqual(read(),[]);
  assert.equal((await call('discover',{server:'one'})).isError,false);
  assert.equal(prompts.length,0);
  assert.deepEqual(read(),['start']);
  const count=prompts.length;
  await call('discover',{server:'one'});
  assert.equal(prompts.length,count);
  assert.deepEqual(read(),['start']);
  answer='always';
  assert.deepEqual((await invoke('A')).content,[{type:'text',text:'ok'}]);
  assert.equal(prompts.at(-1).toolCall.kind,'read');
  assert.match(prompts.at(-1).toolCall.title,/one \/ A/);
  assert.deepEqual(prompts.at(-1).toolCall.rawInput,{path:'project.txt'});
  answer='deny';
  client.tools.stopIdleNow();
  assert.deepEqual((await invoke('A')).content,[{type:'text',text:'ok'}]);
  assert.equal(prompts.length,count+1);
  assert.equal((await invoke('B')).isError,true);
  assert.equal(prompts.at(-1).toolCall.kind,'delete');
  answer='timeout';
  assert.equal((await invoke('C')).isError,true);
  assert.equal(prompts.at(-1).toolCall.kind,'execute');
  assert.equal(expired,1);
  assert.deepEqual(read(),['start','start','A','start','A']);
  client.tools.stopIdleNow();
  fs.writeFileSync(path.join(cwd,'changed'),'1');
  answer='deny';
  assert.equal((await invoke('A')).isError,true);
  const previous=prompts.length;
  await call('discover',{server:'one'});
  assert.equal((await invoke('A')).isError,true);
  assert.equal(prompts.length,previous+1);
  assert.equal(prompts.at(-1).toolCall.kind,'execute');
  answer='allow';
  await invoke(null,'two');
  answer='deny';
  assert.equal((await invoke('A','two')).isError,true);
  assert.match(prompts.at(-1).toolCall.title,/two \/ A/);
  configure(true);
  assert.equal((await invoke('A')).isError,true);
  configure(false);
  answer='allow';
  await invoke();
  answer='deny';
  assert.equal((await invoke('A')).isError,true);
  assert.deepEqual(read().filter(e=>e!=='start'),['A','A']);
});

test('DSH 连续第三次相同命令工具调用不执行，换参数、换服务后重新计数',async t=>{
  const {client,read}=await openClient(t);
  client.sessionId='repeat';
  let sid,id=0,asks=0;
  client.on('request',m=>{
    asks++;
    client.respond(m.id,{outcome:{outcome:'selected',optionId:'always'}});
  });
  async function rpc(method,params){
    const r=await fetch(client.endpoint.url,{method:'POST',headers:{'content-type':'application/json',
      ...(sid?{'Mcp-Session-Id':sid}:{})},body:JSON.stringify({jsonrpc:'2.0',method,id:++id,params})});
    sid ||= r.headers.get('Mcp-Session-Id');
    return (await r.json()).result;
  }
  await rpc('initialize',{protocolVersion:'2025-03-26'});
  const list=server=>rpc('tools/call',{name:'discover',arguments:{server}});
  const run=(path='A',server='one')=>rpc('tools/call',{name:'invoke',arguments:{server,tool:'A',args:{path}}});
  await list('one');
  for(const arg of ['A','A'])assert.equal((await run(arg)).content[0].text,'ok');
  await list('one');
  for(let i=0;i<2;i++)assert.match((await run()).content[0].text,/重复/);
  assert.deepEqual(read().filter(x=>x==='A'),['A','A']);
  for(const arg of ['B','A','A'])assert.equal((await run(arg)).content[0].text,'ok');
  await list('two');
  assert.equal((await run('A','two')).content[0].text,'ok');
  assert.equal((await run()).content[0].text,'ok');
  assert.equal(asks,2);
  assert.equal(read().filter(x=>x==='A').length,7);
  assert.equal((await run()).content[0].text,'ok');
  client.tools.resetRepetition();
  assert.equal((await run()).content[0].text,'ok');
  assert.equal(asks,2);
});

test('新提问发出前只清本会话的重复计数，执行中插话不重置',async t=>{
  const {DshCardSession}=require('../core/dsh-card-session');
  async function member(sessionId){
    const {client,read}=await openClient(t);
    client.sessionId=sessionId;
    let sid,id=0,asks=0;
    client.on('request',m=>{asks++;client.respond(m.id,{outcome:{outcome:'selected',optionId:'always'}});});
    const reply={setHeader(k,v){sid=v;},onAbort(){}};
    const call=async(method,params)=> (await client.tools._request(client.tools.front,sid||'',{jsonrpc:'2.0',id:++id,method,params},reply)).result;
    await call('initialize',{protocolVersion:'2025-03-26'});
    await call('tools/call',{name:'discover',arguments:{server:'one'}});
    const run=async()=> (await call('tools/call',{name:'invoke',arguments:{server:'one',tool:'A',args:{path:'status'}}})).content[0].text;
    return {client,run,read,asks:()=>asks};
  }
  const a=await member('a'), b=await member('b');
  const host=a.client.host;
  host.client={request:async method=>{assert.equal(method,'session/prompt');return [await a.run(),await a.run()];}};
  b.client.host=host;
  const prompt=()=>a.client.request('session/prompt',{sessionId:'a',prompt:[{type:'text',text:'看一下作业状态'}]});
  assert.deepEqual(await prompt(),['ok','ok']);
  assert.equal(await b.run(),'ok');assert.equal(await b.run(),'ok');
  assert.deepEqual(await prompt(),['ok','ok']);
  assert.match(await b.run(),/重复/);
  host.plan={cancel(){},send:async msg=>assert.equal(msg.type,'steer')};
  const record={text:'再查一下'};
  await DshCardSession.prototype.steerQueued.call({client:a.client,host,threadId:'a',
    active:{steerToken:'turn2'},queueControls:()=>({canSteer:true}),
    promptQueue:{cancelled:()=>false,save(){},records:[record]}},record);
  assert.match(await a.run(),/重复/);
  assert.equal(a.asks(),1);
  assert.equal(a.read().filter(x=>x==='A').length,4);
  assert.equal(b.read().filter(x=>x==='A').length,2);
});
