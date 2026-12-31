'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {attachClaudeTools}=require('../core/claude-session-tools');
const {setAssignments}=require('../core/unified-mcp');

test('Claude 整服授权建议只允许当前实际工具，不能提交通配或相邻工具规则',async()=>{
  const {ClaudeNativeSession}=require('../core/claude-native-session');
  const session=Object.assign(Object.create(ClaudeNativeSession.prototype),{
    activities:{toolOwners:new Map()},runtime:{epoch:1,requests:[]},
    claudeTools:{sync(){},routes:new Map([['run_a',{server:'demo',tool:'A'}],['run_b',{server:'demo',tool:'B'}]])},
    update(change){Object.assign(this.runtime,change);}
  });
  const suggestion=toolName=>({type:'addRules',behavior:'allow',rules:[{toolName}],destination:'session'});
  for(const wildcard of ['mcp__hubtools','mcp__hubtools__*']){
    session.request({request_id:wildcard,request:{subtype:'can_use_tool',input:{},tool_name:'mcp__hubtools__run_a',
      permission_suggestions:[suggestion(wildcard)]}});
    const {params}=session.runtime.requests.at(-1);
    assert.equal(params.toolName,'demo / A');
    assert.deepEqual(params.suggestions,[suggestion('mcp__hubtools__run_a')]);
    for(const tool of [wildcard,'mcp__hubtools__run_b'])
      await assert.rejects(session.respond(wildcard,{behavior:'allow',updatedPermissions:[suggestion(tool)]}),
        {code:'CLAUDE_PERMISSION_INVALID'});
  }
});

test('Claude 原生工具列表按服务连接，停用和配置变化后旧名称不能调用',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'claude-tool-test-'));
  const env={USERPROFILE:root,SystemRoot:process.env.SystemRoot||''};
  const settings={env,cwd:root,hubDataDir:root,unifiedMcpContext:{existing:[]}};
  const session={options:settings,runtime:{requests:[],epoch:1},update(data){Object.assign(this.runtime,data);}};
  const log=path.join(root,'audit');
  const events=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n'):[];
  const fixture=path.join(root,'tool.cjs');
  fs.writeFileSync(fixture,`
    const log=value=>require('fs').appendFileSync(process.argv[2],value+'\\n');
    log('start');
    require('readline').createInterface({input:process.stdin}).on('line',line=>{
      const {jsonrpc,id,method,params,...extra}=JSON.parse(line);
      if(method==='tools/call' && Object.keys(extra).length)log('unexpected-fields');
      if(id==null)return;
      let result={};
      if(method==='initialize')result={protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};
      if(method==='tools/list')result={tools:['alpha','beta'].map(name=>({name,inputSchema:{type:'object'},annotations:{readOnlyHint:true}}))};
      if(method==='tools/call'){log(params.name);result={content:[{type:'text',text:'done'}]};}
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
    });
  `);
  const configure=(agents,extra=[])=>{
    fs.writeFileSync(path.join(root,'.claude.json'),JSON.stringify({mcpServers:{demo:{command:process.execPath,args:[fixture,log,...extra]}}}));
    setAssignments(root,[{source:'claude',name:'demo',agents}]);
  };
  let gateway;
  t.after(async()=>{
    gateway?.dispose();
    await new Promise(resolve=>setTimeout(resolve,200));
    fs.rmSync(root,{recursive:true,maxRetries:5,retryDelay:150});
  });
  const args=['--strict-mcp-config'];
  assert.equal(await attachClaudeTools(session,args),null);
  configure(['claude']);
  let mounts=0;
  session.client={control:async({subtype,servers})=>{
    assert.equal(subtype,'mcp_set_servers');
    mounts++;
    args.push('--mcp-config',JSON.stringify({mcpServers:servers}));
    return {added:['hubtools'],errors:{}};
  }};
  const {refreshClaudeTools}=require('../core/claude-session-tools');
  await Promise.all([refreshClaudeTools(session),refreshClaudeTools(session)]);
  assert.equal(mounts,1);
  gateway=session.claudeTools;
  const {url}=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.hubtools;
  let sid,seq=0;
  async function rpc(method,params={}){
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(sid?{'Mcp-Session-Id':sid}:{})},
      body:JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})});
    sid ||=r.headers.get('Mcp-Session-Id');
    return (await r.json()).result;
  }
  const list=async()=>(await rpc('tools/list')).tools;
  const call=name=>rpc('tools/call',{name,arguments:{}});
  assert.ok((await rpc('initialize',{protocolVersion:'2025-03-26'})).capabilities.tools.listChanged);
  const [connect]=await list();
  assert.match(connect.name,/^connect_demo_/);
  assert.deepEqual(events(),[]);
  assert.ok((await call('invoke')).isError);
  await call(connect.name);
  assert.match((await call(connect.name)).content[0].text,/已连接/);
  const [a,b]=await list();
  assert.notEqual(a.name,b.name);
  assert.ok(a.annotations.readOnlyHint);
  assert.deepEqual(events(),['start']);
  assert.equal((await call(a.name)).content[0].text,'done');
  configure([]);
  assert.ok(gateway.routes.has(a.name),'同一轮回答尚未刷新工具清单');
  const replies=[];
  session.client.respond=async(id,response)=>replies.push({id,response});
  session.activities={toolOwners:new Map()};
  for(const id of ['same-turn','next-turn']){
    if(id==='next-turn')await refreshClaudeTools(session);
    require('../core/claude-native-session').ClaudeNativeSession.prototype.request.call(session,{
      request_id:id,request:{subtype:'can_use_tool',tool_name:'mcp__hubtools__'+a.name,input:{}}
    });
    assert.deepEqual(session.runtime.requests,[],id+' 停用后不应再显示审批卡');
    assert.equal(replies.at(-1).id,id);
    assert.equal(replies.at(-1).response.behavior,'deny');
    assert.match(replies.at(-1).response.message,/停用/);
  }
  assert.ok((await call(a.name)).isError);
  assert.deepEqual(await list(),[]);
  configure(['claude'],['changed']);
  assert.ok((await call(b.name)).isError);
  const [changed]=await list();
  session.update=data=>{
    Object.assign(session.runtime,data);
    if(data.requests?.length)queueMicrotask(()=>session.toolConfirmations.get(data.requests[0].id)(false));
  };
  assert.ok((await call(changed.name)).isError);
  assert.deepEqual(events(),['start','alpha']);
});
