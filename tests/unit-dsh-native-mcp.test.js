'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const os=require('node:os');
const fs=require('node:fs');
const {readNativeMcp}=require('../core/dsh-native-mcp');

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-native-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return {root,read:()=>readNativeMcp(root), write(source,text){
    const dir=source==='shared'?root:path.join(root,'profiles',source);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'cordis.patch.yml'),text);
  }};
}
function server(name) {
  return `- insert:
    - id: mcp-server-${name}
      name: "@deepseek-ai/dsh-mcp-manager/server"
      config:
        serverName: ${name}
        transport: stdio
        command: node
        args: [fake-private-argument]
`;
}
test('共用服务独立于两端的管理器开关和损坏配置，仍能停用指定条目',t=>{
  const {root,read,write}=fixture(t);
  write('shared','- id: mcp-manager\n  config:\n    servers:\n      common: {transport: stdio, command: node}\n');
  for(const side of ['web','desktop']){
    write(side,'- id: mcp-manager\n  disabled: true\n');
    assert.equal(read().servers.get('common').enabled,true);
    write(side,'[]');
  }
  for(const side of ['web','desktop'])write(side,'[broken');
  const result=read();
  assert.equal(result.issues.length,2);
  assert.equal(result.servers.get('common').enabled,true);
  write('web',server('demo'));
  write('shared','- id: mcp-server-demo\n  disabled: true\n');
  assert.equal(read().servers.get('demo').enabled,false);
  assert.equal(require('../core/dsh-session-tools').sessionFactory({DSH_HOME:root},root,[]),null);
});
test('原生网页连接器保存后追加的停用行优先，同名桌面条目不重新启用',t=>{
  const {read,write}=fixture(t);
  write('web',server('webtest')+'- id: mcp-server-webtest\n  disabled: true\n');
  write('desktop',server('WebTest')+server('other'));
  write('shared','- id: mcp-manager\n  config:\n    servers:\n      common: {transport: stdio, command: node}\n');
  const {servers,issues}=read();
  assert.deepEqual(issues,[]);
  assert.equal(servers.size,3);
  assert.equal(servers.get('webtest').enabled,false);
  assert.equal(servers.get('common').source,'shared');
  assert.equal(servers.get('other').enabled,true);
  assert.equal(servers.get('other').options.args[0],'fake-private-argument');
  assert.doesNotMatch(JSON.stringify([...servers.values()]),/fake-private/);
});

test('共享宿主的工具入口只随指定会话传递，拒绝、撤销或切换配置时不执行',async t=>{
  const {root,write}=fixture(t);
  const {HostedAcpClient}=require('../core/dsh-card-host');
  const {sessionFactory}=require('../core/dsh-session-tools');
  const template=server('webtest');
  write('web',template);
  const received=[];
  const host={
    ensure:async()=>({agentCapabilities:{mcpCapabilities:{http:true}}}),
    bind(){},closeSession:async()=>{},client:{
      request:async(method,params)=>{received.push(params);return {sessionId:String(received.length)}},
      notify:async()=>{},incoming:new Set(),
    }
  };
  const factory=sessionFactory({DSH_HOME:root},root,[]);
  write('web',template.replace('fake-private-argument','different-argument'));
  const first=new HostedAcpClient(host,{createSessionTools:factory,permissionPolicy:'ask'});
  const second=new HostedAcpClient(host);
  t.after(()=>{first.close();second.close()});
  for(const client of [first,second]){
    await client.start();
    await client.request('session/new',{cwd:root,mcpServers:[]});
  }
  assert.equal(received[0].mcpServers.length,1);
  assert.deepEqual(received[1].mcpServers,[]);
  const gw=first.tools;
  let starts=0;
  gw.spawn=()=>{starts++;throw Error('unexpected spawn')};
  const id='sid';
  gw.sessions.set(id,{key:gw.front.key,streams:new Set()});
  const call=()=>gw._request(gw.front,id,{id:1,method:'tools/call',
    params:{name:'invoke',arguments:{server:'webtest'}}},{onAbort(){}});
  first.once('request',m=>first.respond(m.id,{outcome:{outcome:'selected',optionId:'deny'}}));
  assert.equal((await call()).result.isError,true);
  first.once('request',()=>first.notify('session/cancel',{sessionId:first.sessionId}));
  assert.equal((await call()).result.isError,true);
  first.once('request',m=>{
    write('web',template+'- id: mcp-server-webtest\n  disabled: true\n');
    first.respond(m.id,{outcome:{outcome:'selected',optionId:'allow'}});
  });
  assert.equal((await call()).result.isError,true);
  assert.equal(starts,0);
  assert.equal(first.listenerCount('request'),0);
  await first.release();
  assert.equal(gw.closed,true);
  assert.equal(first.tools,null);
});
test('共用补丁覆盖同名配置，删除后重读不保留旧条目，不执行脚本',t=>{
  const {read,write}=fixture(t);
  write('web',server('demo'));
  write('shared','- id: unrelated\n  disabled: !!js "throw Error()"\n'+server('demo').replace('command: node','command: other'));
  assert.equal(read().servers.get('demo').options.command,'other');
  write('shared','[]');
  assert.equal(read().servers.get('demo').options.command,'node');
  write('web','[]');
  assert.equal(read().servers.size,0);
});
test('配置读取错误不回显原文，无法确认共用开关时不启动',t=>{
  const {read,write}=fixture(t);
  write('web',server('demo'));
  write('shared','[fake-private-value');
  const result=read();
  assert.deepEqual(result.issues,[{source:'shared',reason:'read'}]);
  assert.equal(result.servers.size,0);
});

test('配置损坏提示文件位置，不显示原文，修好后下一次探测清除提示',t=>{
  const {root,write}=fixture(t);
  const messages=[];
  const probe=()=>require('../core/dsh-session-tools').sessionFactory(
    {DSH_HOME:root},root,[],null,s=>messages.push(s));
  write('shared','[private-value');
  assert.equal(probe(),null);
  assert.ok(messages.at(-1)?.includes(path.join(root,'cordis.patch.yml')));
  assert.doesNotMatch(messages.at(-1),/private-value/);
  write('shared',server('one'));
  assert.equal(typeof probe(),'function');
  assert.equal(messages.at(-1),'');
});

test('工具入口构造或监听失败仍可开始普通会话，重连时可恢复',async()=>{
  const {HostedAcpClient}=require('../core/dsh-card-host');
  for(const failure of ['create','connect']){
    let attempts=0,disposed=0,warnings=0;
    const host={bind(){},settled:async()=>{},ensure:async()=>({agentCapabilities:{mcpCapabilities:{http:true}}}),
      client:{request:async(method,p)=>p}};
    const client=new HostedAcpClient(host,{createSessionTools(){
      attempts++;
      if(attempts===1 && failure==='create')throw Error('private-value');
      return {connect:async()=>{if(attempts===1)throw Error('private-value');return {name:'hubtools'};},
        dispose(){disposed++;}};
    }});
    client.on('tools-unavailable',()=>warnings++);
    assert.ok(await client.start());
    assert.equal(warnings,1);
    assert.equal(disposed,failure==='create'?0:1);
    assert.deepEqual(await client.request('session/load',{mcpServers:[]}),{mcpServers:[]});
    await client.start();
    assert.deepEqual(client.endpoint,{name:'hubtools'});
    client.dropTools();
  }
});

test('原生父环境保留运行时、代理、证书和业务变量，清除隐式凭据并允许显式覆盖',t=>{
  const {root,write}=fixture(t);
  write('shared',server('one'));
  const base={DSH_HOME:root,dsH_debug:'1',JAVA_HOME:'java',NODE_EXTRA_CA_CERTS:'ca',
    CUSTOM_PATH:'work',LANG:'en',HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:'local',
    Api_Key:'x',db_PASSWORD:'x',private_secret:'x',AccessToken:'x',AI_HUB_CLI:'internal',
    HUB_SESSION_ID:'private',hub_port:'private',HuB_API_FILE:'private',GITHUB_PATH:'public'};
  const gw=require('../core/dsh-session-tools').sessionFactory(base,root,[])();
  t.after(()=>gw.dispose());
  const env=gw.envFor({baseEnv:gw.env,config:{env:{MY_TOKEN:'explicit',LITERAL:'${LANG}'}}});
  for(const name of ['JAVA_HOME','NODE_EXTRA_CA_CERTS','CUSTOM_PATH','LANG','HTTP_PROXY'])
    assert.equal(env[name],base[name]);
  assert.equal(env.GITHUB_PATH,'public');
  for(const name of ['DSH_HOME','dsH_debug','Api_Key','db_PASSWORD','private_secret','AccessToken','AI_HUB_CLI',
    'HUB_SESSION_ID','hub_port','HuB_API_FILE'])
    assert.equal(name in env,false);
  assert.equal(env.HTTPS_PROXY,base.HTTP_PROXY);
  if(process.platform==='win32')assert.equal(env.http_proxy,base.HTTP_PROXY);
  assert.equal(env.NO_PROXY,'local,localhost,127.0.0.1,::1,[::1]');
  assert.equal(env.NODE_USE_ENV_PROXY,'1');
  assert.equal(env.MY_TOKEN,'explicit');
  assert.equal(env.LITERAL,'${LANG}');
});

function childEnvironment(t,extra){
  const {root,write}=fixture(t);
  write('shared',server('one'));
  const gw=require('../core/dsh-session-tools').sessionFactory({DSH_HOME:root,...extra},root,[])();
  t.after(()=>gw.dispose());
  return gw.envFor({baseEnv:gw.env,config:{}});
}
const spawnRead=(env,expression)=>{
  const r=require('node:child_process').spawnSync(process.execPath,['-p',expression],
    {env:{SystemRoot:process.env.SystemRoot,...env},encoding:'utf8',windowsHide:true});
  assert.equal(r.status,0,r.stderr);
  return r.stdout.trim();
};

test('Hub 与其他 AI 工具的会话变量不进工具进程，用户自己的代理账号和凭据文件与原生一致保留',t=>{
  const own={HTTP_PROXY:'http://user:pass@127.0.0.1:8080',DB_PASS:'mine',GOOGLE_APPLICATION_CREDENTIALS:'C:/mine.json',
    NODE_OPTIONS:'--max-old-space-size=512',CODEX_HOME:'C:/codex',CLAUDE_CONFIG_DIR:'C:/claude'};
  const internal={CODEAGENT_HUB_PORT:'1',CODEAGENT3_CONFIG_DIR:'x',AI_TEAM_HUB_CALLBACK_URL:'x',ARENA_HUB_ID:'x',
    CLAUDE_CODE_HOST_CREDS_FILE:'x',claudecode:'1',CLAUDE_ENV_FILE:'x',CLAUDE_SECURESTORAGE_CONFIG_DIR:'x',
    ANTIGRAVITY_LS_ADDRESS:'x',CODEX_THREAD_ID:'x',ai_hub_codeagent_config_env:'My_Agent_Dir',MY_AGENT_DIR:'pool'};
  const env=childEnvironment(t,{...own,...internal});
  for(const [key,value] of Object.entries(own))assert.equal(env[key],value,key);
  for(const key of Object.keys(internal))assert.equal(key in env,false,key);
});

test('Windows 混合大小写的免代理表与代理协议在真实子进程中保持有效',{skip:process.platform!=='win32'},t=>{
  const bypass=childEnvironment(t,{Http_Proxy:'http://127.0.0.1:1',No_Proxy:'10.0.0.0/8,.internal.example.com'});
  assert.equal(spawnRead(bypass,'process.env.NO_PROXY'),'10.0.0.0/8,.internal.example.com,localhost,127.0.0.1,::1,[::1]');
  const both=childEnvironment(t,{HTTP_PROXY:'http://127.0.0.1:1',No_Proxy:'.a.example',NO_PROXY:'.b.example'});
  assert.match(spawnRead(both,'process.env.no_proxy'),/^\.b\.example,\.a\.example,/);
  const socks=childEnvironment(t,{Http_Proxy:'socks5://127.0.0.1:1080',HTTPS_PROXY:'http://127.0.0.1:1'});
  assert.equal('NODE_USE_ENV_PROXY' in socks,false);
  assert.equal(spawnRead(socks,'process.env.HTTP_PROXY'),'socks5://127.0.0.1:1080');
  const separate=childEnvironment(t,{Https_Proxy:'http://127.0.0.1:2',HTTP_PROXY:'http://127.0.0.1:1'});
  assert.equal(spawnRead(separate,'process.env.HTTPS_PROXY'),'http://127.0.0.1:2');
});

test('Windows 混合大小写的 DSH 目录仍读取其中的停用项和个人技能',{skip:process.platform!=='win32'},t=>{
  const profile=fixture(t),custom=fixture(t);
  fs.mkdirSync(path.join(profile.root,'.dsh'));
  fs.writeFileSync(path.join(profile.root,'.dsh','cordis.patch.yml'),server('one'));
  custom.write('shared',server('one')+'- id: mcp-server-one\n  disabled: true\n');
  fs.mkdirSync(path.join(custom.root,'skills'));
  const env={UserProfile:profile.root,dsh_home:custom.root};
  assert.equal(require('../core/dsh-session-tools').sessionFactory(env,custom.root,[]),null);
  assert.equal(require('../core/skill-plaza/dsh-target').personalSkillRoots(env,'').dshHome,custom.root);
  assert.equal(typeof require('../core/dsh-session-tools').sessionFactory({UserProfile:profile.root},custom.root,[]),'function');
});

test('两个服务连接失败，最新一个恢复后仍显示另一个，最后恢复才清空',async t=>{
  const {root,write}=fixture(t), seen=[];
  write('shared',server('first')+server('second'));
  const gw=require('../core/dsh-session-tools').sessionFactory({DSH_HOME:root},root,[],null,(message,kind)=>seen.push({message,kind}))();
  t.after(()=>gw.dispose());
  gw.spawn=()=>{throw Error('failed');};
  gw.authorize=()=>true;
  gw.sessions.set('a',{key:gw.front.key,streams:new Set()});
  for(const name of ['first','second']){
    await gw._request(gw.front,'a',{id:1,method:'tools/call',params:{name:'invoke',arguments:{server:name}}},{onAbort(){}});
    assert.match(seen.at(-1).message,new RegExp(name));
  }
  const entries=[...gw.entries.values()];
  gw.clearConnectionNotice(entries.find(e=>e.name==='second'));
  assert.match(seen.at(-1).message,/first/);
  assert.equal(seen.at(-1).kind,'dsh-tool-connection');
  gw.clearConnectionNotice(entries.find(e=>e.name==='first'));
  assert.equal(seen.at(-1).message,'');
  assert.ok(!seen.at(-1).kind);
});

test('服务启动失败直接提示名称和剩余秒数，不回显命令，停用即清除',async t=>{
  const {root,write}=fixture(t), seen=[];
  write('shared',server('build-check'));
  const gw=require('../core/dsh-session-tools').sessionFactory({DSH_HOME:root},root,[],null,m=>seen.push(m))();
  t.after(()=>gw.dispose());
  let now=Date.now(), starts=0;
  gw.now=()=>now;
  gw.spawn=()=>{ starts++; throw Error('secret-test-token'); };
  gw.authorize=()=>true;
  gw.sessions.set('a',{key:gw.front.key,streams:new Set()});
  const run=()=>gw._request(gw.front,'a',{id:1,method:'tools/call',
    params:{name:'invoke',arguments:{server:'build-check'}}},{onAbort(){}});
  const first=await run();
  assert.match(seen.at(-1),/build-check.*启动.*检查.*20 秒/);
  const deadline=new Date(Math.ceil((now+20000)/1000)*1000).toTimeString().slice(0,8);
  assert.ok(seen.at(-1).includes(deadline+' 起可重试'));
  assert.equal(first.result.content[0].text,seen.at(-1));
  now+=6500;
  const retry=await run();
  assert.match(seen.at(-1),/build-check.*14 秒/);
  assert.ok(seen.at(-1).includes(deadline+' 起可重试'));
  assert.equal(retry.result.content[0].text,seen.at(-1));
  assert.doesNotMatch(JSON.stringify([seen,first,retry]),/secret-test-token|fake-private-argument/);
  assert.equal(starts,1);
  write('shared','[]');
  gw.refresh();
  assert.equal(seen.at(-1),'');
});
