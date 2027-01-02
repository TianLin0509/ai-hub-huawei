'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const {sessionFactory} = require('../core/dsh-session-tools');
const {HostedAcpClient} = require('../core/dsh-card-host');

async function descriptions(t,names){
  const {SessionTools}=require('../core/dsh-session-tools');
  const gw=new SessionTools({agent:'dsh',cwd:os.tmpdir(),env:{},exclude:new Set(),consent:()=>({ask:false}),
    load:()=>({issues:[],servers:new Map(names.map(name=>[name,{name,enabled:true,source:'shared',
      options:{transport:'stdio',command:'PRIVATE',args:['PRIVATE'],env:{TOKEN:'PRIVATE'}}}]))})});
  t.after(()=>gw.dispose());
  await gw.connect();
  const list=(await gw._request(gw.front,'s',{method:'tools/list'},{})).result.tools;
  assert.doesNotMatch(JSON.stringify(list),/连接时已启用/);
  return {list,hint:gw.serviceHint};
}
test('未启用服务时说明不变',async t=>{
  const {list,hint}=await descriptions(t,[]);
  assert.equal(hint,'');
  assert.equal(list[1].description,'没有清单时只传 server 连接服务并返回工具清单。调用工具时传 server、tool 和 args。');
});
test('异常名称不伪装成可调用的其他服务，不泄露配置',async t=>{
  const text=(await descriptions(t,['正常','危险\n名字\x00','foo\u202Ebar'])).hint;
  assert.match(text,/"正常".*还有 2 个/);
  assert.doesNotMatch(text,/PRIVATE|危险|foo|[\r\n\0]/);
});
test('超长服务名不截成错误的可调用名称',async t=>{
  const text=(await descriptions(t,['x'.repeat(300),'ok'])).hint;
  assert.match(text,/"ok".*还有 1 个/);
  assert.doesNotMatch(text,/xxx/);
});
test('多于三十个服务时说明总长有界，遗漏数准确',async t=>{
  const {hint}=await descriptions(t,Array.from({length:45},(_,i)=>'service-number-'+i));
  const n=(hint.match(/"service-number-/g)||[]).length;
  assert.ok(n>0 && n<=30 && hint.length<=512);
  assert.ok(hint.includes('还有 '+(45-n)+' 个，用查找'));
});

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

test('DSH 延迟工具索引只留名字时，服务名单仍只进入所属会话的系统提示',async t=>{
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const channel=new (require('node:events').EventEmitter)();
  let section;
  install({on(){},effect(){},inject(keys,ready){
    if(keys.includes('systemPrompt'))ready({systemPrompt:{section(value){section=value;}}});
  }},channel);
  const {client,read,configure}=await openClient(t);
  const proc=new (require('node:events').EventEmitter)();
  proc.connected=channel.connected=true;
  proc.send=(m,done)=>{channel.emit('message',m);done();};
  channel.send=(m,done)=>{proc.emit('message',m);done();};
  client.host.members=new Map();
  client.host.bind=(id,member)=>client.host.members.set(id,member);
  client.host.plan=new (require('../core/dsh-plan-bridge').PlanBridge)(client.host,proc);
  client.bind('one-session');
  const text=(id,origin)=>section.text({agent:{session:{id,header:{origin}}}});
  assert.ok(section);
  assert.equal(await client.servicesReady,true);
  assert.equal(section.interpolate,false);
  const first=text('one-session');
  assert.match(first,/mcp__hubtools__invoke.*server.*tool.*args/);
  assert.match(first,/"one".*"two"/);
  assert.doesNotMatch(first,/server\.cjs|node\.exe/);
  assert.equal(text('other-session'),'');
  assert.equal(text('one-session','subagent'),'');
  configure(true);client.tools.refresh();
  assert.equal(text('one-session'),first);
  assert.deepEqual(read(),[]);
  client.dropTools();
  assert.equal(text('one-session'),'');
});

test('DSH 首次调用按说明找服务，两个独立会话各两次模型请求，停用不改说明',async t=>{
  const counts=[];
  for(let round=0;round<2;round++){
    const {client,read,configure}=await openClient(t);
    client.sessionId='round'+round;
    let sid,seq=0,asks=0;
    client.on('request',m=>{asks++;client.respond(m.id,{outcome:{outcome:'selected',optionId:'allow'}})});
    async function rpc(method,params={}){
      const response=await fetch(client.endpoint.url,{method:'POST',headers:{'content-type':'application/json',
        ...(sid?{'Mcp-Session-Id':sid}:{})},body:JSON.stringify({jsonrpc:'2.0',method,id:++seq,params})});
      sid ||= response.headers.get('Mcp-Session-Id');
      return (await response.json()).result;
    }
    await rpc('initialize',{protocolVersion:'2025-03-26'});
    const list=await rpc('tools/list');
    const description=list.tools.find(x=>x.name==='invoke').description;
    assert.doesNotMatch(description,/server\.cjs|node\.exe/);
    assert.deepEqual(read(),[]);
    // 同一个确定性模型。只在上下文中看到目标服务、工具名后才生成相应调用。
    let context=client.tools.serviceHint, requests=0;
    function model(){
      requests++;
      if(!context.includes('"one"'))return {name:'discover',arguments:{}};
      if(!context.includes('"A"'))return {name:'invoke',arguments:{server:'one'}};
      return {name:'invoke',arguments:{server:'one',tool:'A',args:{}}};
    }
    let action;
    do{
      assert.ok(requests<3,context);
      action=model();
      const result=await rpc('tools/call',action);
      assert.ok(!result.isError);
      context+=' '+result.content[0].text;
    }while(!action.arguments.tool);
    assert.deepEqual(read(),['start','A']);
    assert.equal(asks,1);
    counts.push(requests);
    configure(true);
    assert.equal((await rpc('tools/call',action)).isError,true);
    assert.deepEqual(await rpc('tools/list'),list);
    assert.deepEqual(read(),['start','A']);
  }
  assert.deepEqual(counts,[2,2]);
});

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

test('DSH 已明确服务和工具时一次请求即可调用，连接与执行分别审批',async t=>{
  const {client,read,cwd}=await openClient(t);
  client.sessionId='direct';
  let sid,seq=0,allow=false;
  const asks=[];
  client.on('request',m=>{
    asks.push(m.params.toolCall.title);
    client.respond(m.id,{outcome:{outcome:'selected',optionId:allow?'allow':'deny'}});
  });
  async function rpc(method,params={}){
    const response=await fetch(client.endpoint.url,{method:'POST',headers:{'content-type':'application/json',
      ...(sid?{'Mcp-Session-Id':sid}:{})},body:JSON.stringify({jsonrpc:'2.0',method,id:++seq,params})});
    sid ||= response.headers.get('Mcp-Session-Id');
    return (await response.json()).result;
  }
  await rpc('initialize',{protocolVersion:'2025-03-26'});
  const call=(server,tool,args={})=>rpc('tools/call',{name:'invoke',arguments:{server,tool,args}});
  assert.deepEqual(read(),[]);
  assert.equal((await call('one','A')).isError,true);
  assert.deepEqual(read(),['start']);
  assert.equal(asks.length,1);
  allow=true;
  assert.equal((await call('two','B')).content[0].text,'ok');
  assert.match(asks.at(-1),/two.*B/);
  assert.deepEqual(read(),['start','start','B']);
  assert.equal((await call('two','missing')).isError,true);
  assert.equal(asks.length,2);
  assert.deepEqual(read(),['start','start','B']);
  // A changed command must obtain fresh startup consent even for a direct call.
  const file=path.join(cwd,'cordis.patch.yml');
  const patch=JSON.parse(fs.readFileSync(file,'utf8'));
  patch[0].insert[1].config.args.push('changed');
  fs.writeFileSync(file,JSON.stringify(patch));
  allow=false;
  assert.equal((await call('two','B')).isError,true);
  assert.match(asks.at(-1),/确认启动/);
  assert.deepEqual(read(),['start','start','B']);
  allow=true;
  assert.equal((await call('two','B')).content[0].text,'ok');
  assert.match(asks.at(-2),/确认启动/);
  assert.match(asks.at(-1),/two.*B/);
  assert.equal(asks.length,5);
  assert.deepEqual(read(),['start','start','B','start','B']);
});
