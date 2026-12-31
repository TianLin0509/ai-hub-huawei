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
