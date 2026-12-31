'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {preview,fillCredential,resolveTools,assignTools}=require('../core/unified-mcp');
const {createUnifiedPanel}=require('../renderer/unified-tools-panel');

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'test-mcp-ref-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'.dsh'),dataDir=path.join(root,'data');
  const env={USERPROFILE:root,CODEX_HOME:path.join(root,'.codex')};
  for(const d of [home,dataDir,env.CODEX_HOME])fs.mkdirSync(d);
  const values=[];
  // Fake at-rest storage. Only the fixture keeps the plaintext in memory.
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(String(values.push(v))),decryptString:b=>values[Number(b)-1]};
  return {root,home,dataDir,env,safeStorage};
}
test('缺少凭据只提示引用，补填不改用户文件，地址变更后旧值和旧表单失效',t=>{
  const ctx=fixture(t);
  const file=path.join(ctx.env.CODEX_HOME,'config.toml');
  const original='[mcp_servers.demo]\nurl = "https://example.invalid/mcp"\nbearer_token_env_var = "DEMO_TOKEN"\n';
  fs.writeFileSync(file,original);
  const row=preview(ctx).rows[0];
  assert.equal(row.missing.label,'DEMO_TOKEN');
  const request={name:row.name,source:row.source,id:row.missing.id,value:'fake-local-test-value'};
  const updated=fillCredential(ctx,request);
  assert.equal(updated.rows[0].reason,'');
  assignTools(ctx,[{name:'demo',source:'codex',enabled:true}],'claude');
  const load=()=>resolveTools({...ctx,agent:'claude'}).servers.get('demo');
  assert.equal(load().options.headers.Authorization,'Bearer fake-local-test-value');
  assert.equal(updated.rows[0].credentials[0].id,request.id);
  assert.throws(()=>fillCredential(ctx,{...request,value:'无效的请求头'}),/无法加密保存/);
  assert.equal(load().options.headers.Authorization,'Bearer fake-local-test-value');
  fillCredential(ctx,{...request,value:'replacement'});
  assert.equal(load().options.headers.Authorization,'Bearer replacement');
  assert.equal(fs.readFileSync(file,'utf8'),original);
  assert.ok(!JSON.stringify([updated,load()]).includes(request.value));
  for(const f of fs.readdirSync(ctx.dataDir,{recursive:true})){
    const p=path.join(ctx.dataDir,f);
    if(fs.statSync(p).isFile())assert.ok(!fs.readFileSync(p).includes(request.value));
  }
  fs.writeFileSync(file,original.replace('/mcp','/other'));
  assert.equal(load(),undefined);
  assert.throws(()=>fillCredential(ctx,request),/配置已变化/);
});
test('清除本机补填凭据只删除当前字段，不改用户配置和其它引用',t=>{
  const ctx=fixture(t);
  const file=path.join(ctx.env.CODEX_HOME,'config.toml');
  const original='[mcp_servers.demo]\nurl="https://example.invalid/mcp"\nenv_http_headers={A="KEY_A",B="KEY_B"}\n';
  fs.writeFileSync(file,original);
  const {name,source,credentials}=preview(ctx).rows[0];
  const [a,b]=credentials;
  for(const field of [a,b])fillCredential(ctx,{name,source,id:field.id,value:'fixture-only'});
  assert.throws(()=>fillCredential(ctx,{name,source,id:'../other',clear:true}),/配置已变化/);
  const row=fillCredential(ctx,{name,source,id:a.id,clear:true}).rows[0];
  assert.equal(row.missing.id,a.id);
  assert.equal(row.credentials.find(f=>f.id===b.id).saved,true);
  assert.equal(fs.existsSync(path.join(ctx.dataDir,'mcp-credentials',a.id+'.enc')),false);
  assert.equal(fs.readFileSync(file,'utf8'),original);
});
test('资源页清除凭据需确认且不提交输入框值，保留主进程的配置变更提示',async()=>{
  const item={source:'codex',name:'demo',agents:[],enabled:true,credentials:[{id:'a',label:'DEMO_TOKEN',saved:true}]};
  const calls=[];
  const panel=createUnifiedPanel({esc:String,active:()=>true,render(){},ipcRenderer:{async invoke(_,request){
    if(!request)return {ok:true,data:{rows:[item]}};
    calls.push({...request});return {ok:false,error:'工具配置已变化，请刷新后重试'};
  }}});
  await panel.load();
  const draw=()=>panel.view({},800,false);
  draw();panel.click({dataset:{utRepair:'0'}});
  assert.match(draw(),/清除凭据/);
  const field={value:'unused'}, b={dataset:{utClear:'0'},closest:()=>({querySelector:()=>field})};
  panel.click(b);
  assert.equal(calls.length,0);
  assert.match(b.textContent,/确认/);
  panel.click(b);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls,[{name:'demo',source:'codex',id:'a',clear:true}]);
  assert.match(draw(),/工具配置已变化/);
});
test('Codex 内联表保留带逗号等号的头，保留头和不支持的模板不允许启用',t=>{
  const ctx=fixture(t);
  ctx.env.API='literal${part';
  fs.writeFileSync(path.join(ctx.env.CODEX_HOME,'config.toml'),[
    '[mcp_servers.good]','url="https://example.invalid"','http_headers = { "X-Tag" = "x,y=z" }',
    "env_http_headers = { X-Auth = 'API' }",
    '[mcp_servers.bad]','url="https://example.invalid"','env_http_headers={ "Mcp-Session-Id" = "API" }',
    '[mcp_servers.bad2]','url="https://example.invalid"','http_headers={ "X-Test" = "${VAR:-default}" }'
  ].join('\n'));
  const rows=preview(ctx).rows;
  assert.equal(rows.length,3);
  assert.deepEqual(rows.filter(r=>!r.reason).map(r=>r.name),['good']);
  assignTools(ctx,[{name:'good',source:'codex',enabled:true}],'dsh');
  const cfg=resolveTools({...ctx,agent:'dsh'}).servers.get('good').options;
  assert.equal(cfg.headers['X-Tag'],'x,y=z');
  assert.equal(cfg.headers['X-Auth'],ctx.env.API);
});
test('已保存的值不回显，可在工具行重新输入',async()=>{
  const item={source:'codex',name:'demo',agents:[],enabled:true,credentials:[{id:'a',label:'DEMO_TOKEN'}]};
  const panel=createUnifiedPanel({esc:String,active:()=>true,render(){},ipcRenderer:{async invoke(){return {ok:true,data:{rows:[item]}};}}});
  await panel.load();
  const draw=()=>panel.view({},800,false);
  assert.match(draw(),/更换凭据/);
  panel.click({dataset:{utRepair:'0'}});
  assert.match(draw(),/type="password" data-ut-secret/);
  assert.doesNotMatch(draw(),/type="password"[^>]*value=/);
});
test('DSH 凭据引用和 Claude 请求头可读取指定用户环境变量，内部变量不能自动继承',t=>{
  const ctx=fixture(t);
  ctx.env.DEMO='sample';
  ctx.env.HUB_SESSION_KEY='internal';
  fs.writeFileSync(path.join(ctx.home,'cordis.patch.yml'),'- id: mcp-manager\n  config:\n    servers:\n      local: {transport: stdio, command: node, expandTemplates: true, env: {AUTH: "${credential:DEMO}"}}\n');
  fs.writeFileSync(path.join(ctx.root,'.claude.json'),JSON.stringify({mcpServers:{
    remote:{url:'https://example.invalid',type:'http',headers:{Authorization:'Bearer ${DEMO}'}},
    private:{url:'https://example.invalid',type:'http',headers:{Authorization:'Bearer ${HUB_SESSION_KEY}'}}
  }}));
  const state=preview(ctx);
  assert.equal(state.rows.find(r=>r.name==='private').reason,'缺少凭据');
  assignTools(ctx,[{source:'claude',name:'remote',enabled:true}],'dsh');
  const {servers}=resolveTools({...ctx,agent:'dsh'});
  assert.equal(servers.get('local').options.env.AUTH,'sample');
  assert.equal(servers.get('remote').options.headers.Authorization,'Bearer sample');
  assert.doesNotMatch(JSON.stringify(state),/sample|internal/);
});
test('加密服务不可用时不保存明文，不返回底层异常',t=>{
  const ctx=fixture(t);
  fs.writeFileSync(path.join(ctx.root,'.claude.json'),JSON.stringify({mcpServers:{demo:{command:'node',env:{KEY:'${DEMO}'}}}}));
  const row=preview(ctx).rows[0];
  ctx.safeStorage.isEncryptionAvailable=()=>false;
  assert.throws(()=>fillCredential(ctx,{...row,id:row.missing.id,value:'fixture-only'}),/无法加密保存/);
  assert.deepEqual(fs.readdirSync(ctx.dataDir),[]);
});
test('就地补填后立即清空输入，不显示 IPC 错误内容',async()=>{
  const item={source:'codex',name:'demo',reason:'缺少凭据',enabled:true,agents:[],missing:{id:'x',label:'DEMO_TOKEN'}};
  const field={value:'fixture-only'};
  let calls=0;
  const panel=createUnifiedPanel({esc:String,active:()=>true,render(){},ipcRenderer:{async invoke(method,req){
    if(method.endsWith('-credential')){
      calls++;assert.equal(field.value,'');assert.equal(req.value,'fixture-only');
      throw Error(req.value);
    }
    return {ok:true,data:{rows:[item]}};
  }}});
  await panel.load();
  const draw=()=>panel.view({},800,false);
  draw();
  panel.click({dataset:{utRepair:'0'}});
  assert.match(draw(),/type="password"/);
  panel.click({dataset:{utFill:'0'},closest:()=>({querySelector:()=>field})});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  assert.equal(field.value,'');
  assert.doesNotMatch(draw(),/fixture-only/);
  assert.match(draw(),/保存失败/);
});

test('存在待补填字段时可选择清除另一项已保存凭据，重绘后保持一致',async()=>{
  const missing={id:'b',label:'B'};
  const item={source:'codex',name:'demo',agents:[],enabled:true,missing,credentials:[{id:'a',label:'A',saved:true},missing]};
  const panel=createUnifiedPanel({esc:String,active:()=>true,render(){},ipcRenderer:{invoke:async()=>({ok:true,data:{rows:[item]}})}});
  await panel.load();
  const draw=()=>panel.view({},800,false);
  draw();panel.click({dataset:{utRepair:'0'}});
  assert.match(draw(),/data-ut-clear="0" disabled/);
  const clear={dataset:{utClear:'0'}};
  panel.input({dataset:{utCredential:''},value:'a',closest:()=>({querySelector:key=>key==='[data-ut-clear]'?clear:null})});
  assert.equal(clear.disabled,false);
  assert.match(draw(),/value="a" selected/);
  assert.doesNotMatch(draw(),/data-ut-clear="0" disabled/);
});
