'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {sessionFactory}=require('../core/dsh-session-tools');
const {preview,assignTools}=require('../core/unified-mcp');
const {HttpClient,validHttp}=require('../core/mcp-http-client');

async function setup(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-http-test-'));
  const home=path.join(root,'.dsh'),dataDir=path.join(root,'data');
  const env={USERPROFILE:root,DSH_HOME:home};
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(root,'.codex'));
  const events=[];
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  let serial=0;
  const server=http.createServer(async(req,res)=>{
    if(req.method==='DELETE'){res.writeHead(204).end();return;}
    let raw='';
    for await(const chunk of req)raw+=chunk;
    const {id,method,params}=JSON.parse(raw);
    const session=req.headers['mcp-session-id'];
    events.push({id,route:req.url,session,method,params,auth:req.headers.authorization==='Bearer demo-value'});
    if(req.url==='/gate'&&method==='initialize')await gate;
    if(req.url==='/slow'&&method==='tools/call')return;
    if(req.url==='/redirect'){res.writeHead(307,{location:'/blocked'}).end();return;}
    if(!id){res.writeHead(202).end();return;}
    let result;
    if(method==='initialize'){
      res.setHeader('Mcp-Session-Id','s'+(++serial));
      result={protocolVersion:'2025-06-18',capabilities:{tools:{}}};
    }else if(method==='tools/list'){
      result={tools:[{name:'save',inputSchema:{type:'object'},annotations:{destructiveHint:true}}]};
    }else result={content:[{type:'text',text:'ok'}]};
    const json=JSON.stringify({jsonrpc:'2.0',id,result});
    if(method==='tools/list'){
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      res.write(': ready\r\n\r\nevent: message\r\ndata: '+json.slice(0,8));
      res.end(json.slice(8)+'\r\n\r\n');
    }else res.writeHead(200,{'Content-Type':'application/json'}).end(json);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>{server.close();server.closeAllConnections();fs.rmSync(root,{recursive:true,force:true});});
  const url='http://127.0.0.1:'+server.address().port;
  const file=path.join(root,'.claude.json');
  const write=route=>fs.writeFileSync(file,JSON.stringify({mcpServers:{demo:{type:'http',url:url+route,headers:{Authorization:'Bearer demo-value'}}}}));
  write('/mcp');
  return {root,dataDir,env,home,events,url,write,release};
}

test('三家网址型配置仅展示名称和状态，不展示 URL 或密钥',async t=>{
  const ctx=await setup(t);
  fs.writeFileSync(path.join(ctx.root,'.codex','config.toml'),'[mcp_servers.other]\nurl = "'+ctx.url+'/other"\n');
  fs.writeFileSync(path.join(ctx.home,'cordis.patch.yml'),'- id: mcp-manager\n  config:\n    servers:\n      shared: {transport: streamable-http, url: "'+ctx.url+'/shared"}\n');
  const data=preview(ctx);
  assert.deepEqual(data.rows.filter(r=>!r.reason).map(r=>r.name).sort(),['demo','other','shared']);
  assert.doesNotMatch(JSON.stringify(data),/demo-value|127\.0\.0\.1/);
  assert.equal(ctx.events.length,0);
});
test('HTTP 清单无需审批，拒绝不执行，分别建连，命令变更与停用使授权失效',async t=>{
  const ctx=await setup(t);
  const assign=enabled=>assignTools(ctx,[{name:'demo',source:'claude',enabled}],'dsh');
  assign(true);
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir)();
  t.after(()=>gw.dispose());
  let sid,decision=false,seq=0;
  const approvals=[];
  gw.authorize=card=>{approvals.push(card);return decision;};
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  const init=()=>gw._request(gw.front,'',{id:++seq,method:'initialize',params:{}},reply);
  const call=(name,args)=>gw._request(gw.front,sid,{id:++seq,method:'tools/call',params:{name,arguments:args}},reply);
  const list=()=>call('discover',{server:'demo'});
  const save=()=>call('invoke',{server:'demo',tool:'save',args:{x:1}});
  await init();
  await call('discover',{});
  assert.equal(ctx.events.length,0);
  assert.match((await list()).result.content[0].text,/save/);
  assert.equal(approvals.length,0);
  await save();
  assert.equal(approvals[0].kind,'delete');
  assert.equal(ctx.events.filter(e=>e.method==='tools/call').length,0);
  decision='always';
  assert.equal((await save()).result.content[0].text,'ok');
  await init();
  await save();
  assert.deepEqual(ctx.events.filter(e=>e.method==='tools/call').map(e=>e.session),['s1','s2']);
  assert.ok(ctx.events.every(e=>e.auth));
  ctx.write('/changed');
  decision=false;
  await call('invoke',{server:'demo'});
  assert.ok(approvals.at(-1).forceConfirmation);
  assert.ok(!ctx.events.some(e=>e.route==='/changed'));
  assign(false);
  await save();
  assert.equal(ctx.events.filter(e=>e.method==='tools/call').length,2);
});
test('拒绝重定向、URL 用户密码和协议头覆盖',async t=>{
  const {url,events}=await setup(t);
  const cfg={url:url+'/redirect',transport:'streamable-http'};
  assert.equal(validHttp({...cfg,url:'https://user:password@example.invalid'}),false);
  assert.equal(validHttp({...cfg,headers:{'MCP-Session-Id':'wrong'}}),false);
  await assert.rejects(new HttpClient(cfg,()=>{}).ensure());
  assert.deepEqual(events.map(e=>e.route),['/redirect']);
});
test('远程调用沿用网关超时，超时与主动停止都通知远端原请求编号，不重试',async t=>{
  const ctx=await setup(t);
  ctx.write('/slow');
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],'dsh');
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir)();
  t.after(()=>gw.dispose());
  gw.authorize=()=>true;
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  const send=(id,name,args)=>gw._request(gw.front,sid,{id,method:'tools/call',params:{name,arguments:{server:'demo',...args}}},reply);
  await send(2,'discover',{});
  const waitFor=async predicate=>{
    for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,10));
    assert.ok(predicate());
  };
  const calls=()=>ctx.events.filter(e=>e.method==='tools/call');
  const cancelled=()=>ctx.events.filter(e=>e.method==='notifications/cancelled');
  for(const [i,limit] of [250,0].entries()){
    gw.callTimeoutMs=limit;
    const task=send(i+3,'invoke',{tool:'save',args:{}});
    await waitFor(()=>calls().length===i+1);
    if(!limit)gw._onNotification(gw.front,sid,{method:'notifications/cancelled',params:{requestId:i+3}});
    await waitFor(()=>cancelled().length===i+1);
    assert.match((await task).result.content[0].text,/结果未知/);
    assert.equal(cancelled()[i].params.requestId,calls()[i].id);
  }
  assert.equal(calls().length,2);
});

test('握手期间取消，不继续索取清单或调用',async t=>{
  const ctx=await setup(t);
  ctx.write('/gate');
  assignTools(ctx,[{source:'claude',name:'demo',enabled:true}],'dsh');
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir)();
  t.after(()=>gw.dispose());
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  const pending=gw._request(gw.front,sid,{id:2,method:'tools/call',params:{name:'discover',arguments:{server:'demo'}}},reply);
  for(let i=0;i<200&&!ctx.events.length;i++)await new Promise(r=>setTimeout(r,10));
  gw._onNotification(gw.front,sid,{method:'notifications/cancelled',params:{requestId:2}});
  ctx.release();
  await pending;
  assert.equal(ctx.events[0].method,'initialize');
  assert.ok(!ctx.events.some(e=>e.method.startsWith('tools/')));
});

test('HTTPS 使用系统根证书，仅信任指定根且保持证书校验',async t=>{
  const tls=require('node:tls');
  const {execFileSync}=require('node:child_process');
  const {root}=await setup(t);
  const key=path.join(root,'test.key'),cert=path.join(root,'test.crt');
  let options,ca;
  if(process.platform==='win32'){
    // Generate an ephemeral fixture in memory, without installing a root or
    // placing a private key in the test tree, logs or certificate store.
    const script=[
      '$ErrorActionPreference="Stop"',
      '$rsa=[System.Security.Cryptography.RSACng]::new(2048)',
      '$req=[System.Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=localhost",$rsa,[System.Security.Cryptography.HashAlgorithmName]::SHA256,[System.Security.Cryptography.RSASignaturePadding]::Pkcs1)',
      '$san=[System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()',
      '$san.AddIpAddress([System.Net.IPAddress]::Loopback)',
      '$req.CertificateExtensions.Add($san.Build())',
      '$now=[DateTimeOffset]::UtcNow',
      '$crt=$req.CreateSelfSigned($now.AddMinutes(-5),$now.AddHours(1))',
      '[Console]::Write([Convert]::ToBase64String($crt.RawData)+" "+[Convert]::ToBase64String($crt.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx,"fixture")))'
    ].join(';');
    const data=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],{windowsHide:true,encoding:'utf8'});
    const [der,pfx]=data.trim().split(' ');
    options={pfx:Buffer.from(pfx,'base64'),passphrase:'fixture'};
    ca=new (require('node:crypto').X509Certificate)(Buffer.from(der,'base64')).toString();
  }else{
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1','-keyout',key,'-out',cert],{windowsHide:true,stdio:'ignore'});
    ca=fs.readFileSync(cert,'utf8');
    options={key:fs.readFileSync(key),cert:ca};
  }
  const server=require('node:https').createServer(options,async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    const {id}=JSON.parse(body);
    res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result:{ok:true}}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>server.close());
  const client=new HttpClient({transport:'streamable-http',url:'https://127.0.0.1:'+server.address().port},()=>{});
  const get=tls.getCACertificates;
  t.mock.method(tls,'getCACertificates',kind=>kind==='system'?[]:get(kind));
  await assert.rejects(client.send('ping',{},3000));
  tls.getCACertificates.mock.mockImplementation(kind=>kind==='system'?[ca]:get(kind));
  assert.deepEqual(await client.send('ping',{},3000),{ok:true});
});
