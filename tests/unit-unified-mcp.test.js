'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const os=require('node:os');
const path=require('node:path');
const fs=require('node:fs');
const {resolveTools,setAssignments,selection}=require('../core/unified-mcp');
const {sessionFactory}=require('../core/dsh-session-tools');

function setup(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-mcp-ref-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const dataDir=path.join(root,'hub'),home=path.join(root,'.dsh');
  const env={USERPROFILE:root,DSH_HOME:home,CODEX_HOME:path.join(root,'.codex')};
  for(const dir of [home,env.CODEX_HOME])fs.mkdirSync(dir);
  const claude=path.join(root,'.claude.json'),codex=path.join(env.CODEX_HOME,'config.toml');
  const read=(agent='dsh')=>resolveTools({env,home,dataDir,agent});
  return {root,home,dataDir,env,claude,codex,read};
}
test('切换账号后，三家会话仍读取管理页点亮的工具，不执行账号目录里的同名命令',t=>{
  const {root,env,dataDir,claude}=setup(t);
  const {sourceRoots,assignTools}=require('../core/unified-mcp');
  const roots=sourceRoots(root);
  const account=path.join(root,'account');
  fs.mkdirSync(account);
  for(const [file,command] of [[claude,'selected'],[path.join(account,'.claude.json'),'other']]){
    fs.writeFileSync(file,JSON.stringify({mcpServers:{demo:{command}}}));
  }
  for(const agent of ['dsh','claude','codex']){
    assignTools({...roots,dataDir},[{name:'demo',source:'claude',enabled:true}],agent);
    const factory=sessionFactory({...env,CLAUDE_CONFIG_DIR:account},root,[],dataDir,undefined,agent,undefined,roots);
    const gateway=factory();
    try{
      assert.equal(gateway.load().servers.get('demo').options.command,'selected');
      assert.equal(gateway.upstreams.size,0);
    }finally{gateway.dispose();}
  }
});
test('Claude 会话保留附带工具，并把同名工具排除在统一入口外',t=>{
  const {root,env,dataDir,claude}=setup(t);
  const file=path.join(root,'extra.json');
  fs.writeFileSync(file,JSON.stringify({mcpServers:{extra:{command:'node'}}}));
  fs.writeFileSync(claude,JSON.stringify({mcpServers:{extra:{command:'other'},demo:{command:'demo'}}}));
  const {claudeContext}=require('../core/unified-mcp');
  const {existing}=claudeContext({mcpConfigFile:file},{keptServers:['builtin']});
  assert.deepEqual(existing,[{name:'builtin'},{name:'extra'}]);
  setAssignments(dataDir,['extra','demo'].map(name=>({name,source:'claude',agents:['claude']})));
  const gateway=sessionFactory(env,root,existing,dataDir,undefined,'claude')();
  try{gateway.refresh();assert.deepEqual([...gateway.targets.keys()],['demo']);}
  finally{gateway.dispose();}
});
test('Codex 编辑前确认的只读沙箱支持新建、恢复与分支，纯只读不启用',()=>{
  const {codexEligible}=require('../core/unified-mcp');
  for(const extra of [{},{resumeId:'old'},{forkId:'old'}])
    assert.ok(codexEligible({permissionMode:'default',...extra},'on-request','read-only'));
  assert.ok(!codexEligible({permissionMode:'plan'},'on-request','read-only'));
  assert.ok(!codexEligible({permissionMode:'default'},'never','read-only'));
});
test('同名配置仍分配给其他会话时不可换源，全部关闭后可选另一个来源',t=>{
  const {env,home,dataDir,claude,codex,read}=setup(t);
  fs.writeFileSync(claude,JSON.stringify({mcpServers:{demo:{command:'one'}}}));
  fs.writeFileSync(codex,'[mcp_servers.demo]\ncommand="two"');
  const {assignTools}=require('../core/unified-mcp');
  const select=(source,agent,enabled)=>assignTools({env,home,dataDir},[{name:'demo',source,enabled}],agent);
  select('claude','dsh',true);
  assert.throws(()=>select('codex','claude',true));
  select('claude','dsh',false);
  assert.equal(read().servers.size,0);
  select('codex','claude',true);
  assert.equal(read('claude').servers.get('demo').options.command,'two');
  assert.equal(read().servers.size,0);
});
test('三家引用只记录来源与分配，读取最新密钥，不修改原文件',t=>{
  const {root,home,dataDir,env,claude,codex,read}=setup(t);
  const original=JSON.stringify({mcpServers:{Demo:{command:'node',args:['fixture-private']}}});
  const raw='[mcp_servers."one.two"]\ncommand="node"\nargs=["fixture-private"]\n[mcp_servers."one.two".env]\nKEY="key-private"';
  fs.writeFileSync(claude,original);
  fs.writeFileSync(codex,raw);
  assert.equal(sessionFactory(env,root,[],dataDir),null);
  setAssignments(dataDir,[
    {name:'Demo',source:'claude',agents:['dsh'],env:{KEY:'fixture-private'}},
    {name:'one.two',source:'codex',agents:['dsh','claude']}
  ]);
  assert.equal(read().servers.size,2);
  assert.equal(read('claude').servers.size,1);
  assert.equal(read('codex').servers.size,0);
  assert.equal(read().servers.get('one.two').options.env.KEY,'key-private');
  assert.equal(read().servers.get('demo').options.args[0],'fixture-private');
  assert.doesNotMatch(JSON.stringify([...read().servers.values()]),/private/);
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir,'unified-mcp.json'),'utf8'),/private/);
  assert.equal(fs.readFileSync(claude,'utf8'),original);
  assert.equal(fs.readFileSync(codex,'utf8'),raw);
  const gw=sessionFactory(env,root,[],dataDir)();
  t.after(()=>gw.dispose());
  gw.refresh();
  assert.equal(gw.targets.size,2);
  fs.writeFileSync(codex,raw.replace('key-private','rotated'));
  gw.refresh();
  assert.equal(gw.entries.get(gw.targets.get('one.two').key).config.env.KEY,'rotated');
  setAssignments(dataDir,[{name:'one.two',source:'codex',agents:[]}]);
  gw.refresh();
  assert.equal(gw.targets.size,1);
  assert.equal(selection(dataDir).size,2);
  assert.deepEqual(fs.readdirSync(home),[]);
});

test('Claude 导入 Codex 时仅存引用，源文件只读，停用立即撤销',t=>{
  const {dataDir,env,home,codex,read}=setup(t);
  const raw='[mcp_servers.demo]\ncommand="node"\n[mcp_servers.demo.env]\nKEY="fake-local-only"';
  fs.writeFileSync(codex,raw);
  const assign=enabled=>require('../core/unified-mcp').assignTools({dataDir,env,home},
    [{source:'codex',name:'demo',enabled}],'claude');
  assert.doesNotMatch(JSON.stringify(assign(true)),/fake-local-only/);
  assert.equal(read('claude').servers.get('demo').options.env.KEY,'fake-local-only');
  assert.doesNotMatch(fs.readFileSync(path.join(dataDir,'unified-mcp.json'),'utf8'),/fake-local-only/);
  assign(false);
  assert.equal(read('claude').servers.size,0);
  assert.equal(fs.readFileSync(codex,'utf8'),raw);
});

test('同名只运行指定来源，停用、缺文件、损坏时不回落到另一家',t=>{
  const {dataDir,home,claude,read}=setup(t);
  fs.writeFileSync(path.join(home,'cordis.patch.yml'),JSON.stringify([{insert:[{
    id:'local',name:'@deepseek-ai/dsh-mcp-client',config:{serverName:'demo',transport:'stdio',command:'native'}
  }]}]));
  assert.equal(read().servers.get('demo').options.command,'native');
  require('../core/unified-mcp').assignTools({env:{USERPROFILE:path.dirname(home)},home,dataDir},
    [{name:'demo',source:'dsh',enabled:true}],'codex');
  assert.equal(read().servers.get('demo').options.command,'native');
  assert.equal(read('codex').servers.get('demo').options.command,'native');
  setAssignments(dataDir,[{name:'DEMO',source:'claude',agents:['dsh']}]);
  assert.equal(read().servers.size,0);
  fs.writeFileSync(claude,JSON.stringify({mcpServers:{demo:{command:'other'}}}));
  assert.equal(read().servers.size,1);
  assert.equal(read().servers.get('demo').options.command,'other');
  fs.writeFileSync(claude,JSON.stringify({mcpServers:{demo:{command:'other',disabled:true}}}));
  assert.equal(read().servers.get('demo').enabled,false);
  fs.writeFileSync(claude,'{private-fixture');
  assert.equal(read().servers.size,0);
  assert.doesNotMatch(JSON.stringify(read().issues),/private/);
  setAssignments(dataDir,[{name:'DEMO',source:'dsh',agents:['claude']}]);
  assert.equal(read().servers.size,0);
  assert.equal(read('claude').servers.get('demo').options.command,'native');
  assert.throws(()=>setAssignments(dataDir,[{name:'demo',source:'project',agents:['dsh']}]));
});

test('不转接带有工具限制的 Codex 配置，避免丢失权限设置',t=>{
  const {dataDir,codex,read}=setup(t);
  fs.writeFileSync(codex,'[mcp_servers.foo]\ncommand="node"\ndisabled_tools=["remove"]');
  setAssignments(dataDir,[{name:'foo',source:'codex',agents:['dsh']}]);
  assert.equal(read().servers.size,0);
  assert.equal(read().issues.length,1);
});

test('管理页只能提交来源、名称和开关，不得传入替换命令或读取密钥',async t=>{
  const {root,dataDir,claude,codex,read}=setup(t);
  fs.writeFileSync(claude,JSON.stringify({mcpServers:{demo:{command:'node',env:{KEY:'hidden-fixture'}}}}));
  fs.writeFileSync(codex,'[mcp_servers.extra]\ncommand="node"\nargs=["hidden-fixture"]');
  const {CapabilityService}=require('../core/capability-service');
  const sessionManager={config:{companyCli:true}};
  const service=new CapabilityService({sessionManager,dataDir,homeDir:root});
  const handlers=new Map();
  require('../main/ipc/capability-handlers').registerCapabilityIpc({handle:(k,v)=>handlers.set(k,v)},service);
  const inspect=handlers.get('capabilities:unified-mcp-preview');
  const save=handlers.get('capabilities:unified-mcp-dsh');
  const response=await inspect(null);
  assert.equal(response.ok,true);
  assert.equal(response.data.rows.length,2);
  assert.doesNotMatch(JSON.stringify(response),/hidden-fixture|command|node/);
  const changes=response.data.rows.map(({source,name})=>({name,source,enabled:true,command:'override'}));
  assert.equal((await save(null,{changes:[...changes,changes[0]]})).ok,false);
  assert.equal(read().servers.size,0);
  const updated=await save(null,{changes});
  assert.equal(updated.ok,true);
  assert.doesNotMatch(JSON.stringify(updated),/hidden-fixture|override/);
  assert.equal(read().servers.get('demo').options.command,'node');
  assert.equal(read().servers.size,2);
  sessionManager.config.unifiedTools=false;
  assert.equal((await inspect(null)).ok,false);
  assert.equal((await save(null,{changes})).ok,false);
});
