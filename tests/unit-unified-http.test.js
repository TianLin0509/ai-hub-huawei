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
    if(req.url==='/login')return res.writeHead(401).end('private-error-body');
    if(req.url==='/challenge')return res.writeHead(403,{'WWW-Authenticate':'Bearer realm="private-realm"'}).end();
    if(req.url==='/gate'&&method==='initialize')await gate;
    if(req.url==='/slow'&&method==='tools/call')return;
    if(req.url==='/drop' && method==='tools/call' && events.filter(e=>e.method===method).length===1)
      return res.destroy();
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
for(const route of ['/login','/challenge'])test('远程服务要求授权时工具与资源页均提示登录，不暴露原始错误 '+route,async t=>{
  const ctx=await setup(t);
  ctx.write(route);
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],'dsh');
  const notices=[]; const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir,m=>notices.push(m))();
  t.after(()=>gw.dispose());
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  const result=await gw._request(gw.front,sid,{id:2,method:'tools/call',
    params:{name:'discover',arguments:{server:'demo'}}},reply);
  const view=preview(ctx);
  assert.match(result.result.content[0].text,/这个服务需要登录授权/);
  assert.match(notices.at(-1),/demo.*登录授权/);
  assert.doesNotMatch(JSON.stringify(notices),/private-|demo-value|127\.0\.0/);
  assert.equal(view.rows.find(r=>r.name==='demo').notice,'这个服务需要登录授权');
  assert.doesNotMatch(JSON.stringify([result,view]),/private-|demo-value|127\.0\.0/);
  ctx.write('/mcp');
  assert.ok(!preview(ctx).rows.find(r=>r.name==='demo').notice);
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
test('远程执行中断线，卡片提示先核对结果，不重试，后续成功清除',async t=>{
  const ctx=await setup(t), notices=[];
  ctx.write('/drop');
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],'dsh');
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir,m=>notices.push(m))();
  t.after(()=>gw.dispose());
  gw.authorize=()=>true;
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  const send=(id,name,args)=>gw._request(gw.front,sid,{id,method:'tools/call',params:{name,arguments:{server:'demo',...args}}},reply);
  await send(2,'discover',{});
  const failed=await send(3,'invoke',{tool:'save',args:{}});
  assert.equal(ctx.events.filter(e=>e.method==='tools/call').length,1);
  assert.match(notices.at(-1),/demo.*结果未知.*核对.*不要直接重试/);
  assert.equal(failed.result.content[0].text,notices.at(-1));
  assert.doesNotMatch(JSON.stringify(notices),/127\.0\.0|demo-value|socket|ECONN/);
  const next=await send(4,'invoke',{tool:'save',args:{another:true}});
  assert.equal(next.result.content[0].text,'ok');
  assert.equal(notices.at(-1),'');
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
      '$san.AddDnsName("mcp.invalid")',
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
      '-subj','/CN=localhost','-addext','subjectAltName=IP:127.0.0.1,DNS:mcp.invalid','-keyout',key,'-out',cert],{windowsHide:true,stdio:'ignore'});
    ca=fs.readFileSync(cert,'utf8');
    options={key:fs.readFileSync(key),cert:ca};
  }
  const received=[];
  const server=require('node:https').createServer(options,async(req,res)=>{
    received.push([!!req.headers['proxy-authorization'],req.headers.authorization==='Bearer target-fixture']);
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
  const connects=[];
  const proxy=http.createServer();
  const sockets=new Set();
  proxy.on('connect',(req,socket,head)=>{
    connects.push([req.url,!!req.headers['proxy-authorization'],!!req.headers.authorization]);
    const upstream=require('node:net').connect(server.address().port,'127.0.0.1',()=>{
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if(head.length)upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    for(const s of [socket,upstream]){
      sockets.add(s);
      s.on('error',()=>{socket.destroy();upstream.destroy();});
    }
  });
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  t.after(()=>{for(const s of sockets)s.destroy();proxy.close();});
  t.mock.method(require('node:dns'),'lookup',(_host,_opts,cb)=>cb(Error('Unexpected DNS lookup')));
  const tunnel=new HttpClient({transport:'streamable-http',url:'https://mcp.invalid/mcp',
    headers:{Authorization:'Bearer target-fixture'}},()=>{},
    {HTTPS_PROXY:'http://user:fixture@127.0.0.1:'+proxy.address().port});
  assert.deepEqual(await tunnel.send('ping',{},3000),{ok:true});
  assert.deepEqual(connects,[['mcp.invalid:443',true,false]]);
  assert.deepEqual(received,[[false,false],[false,true]]);
});

test('Codex 自有接口已清代理时，网址工具仍用用户代理，不写回子进程',async t=>{
  const ctx=await setup(t);
  const keys=['HTTP_PROXY','http_proxy','NO_PROXY','no_proxy'];
  const saved=keys.map(k=>process.env[k]);
  t.after(()=>keys.forEach((k,i)=>{if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];}));
  process.env.http_proxy=process.env.HTTP_PROXY=ctx.url;
  process.env.no_proxy=process.env.NO_PROXY='localhost';
  const url='http://mcp.invalid:'+new URL(ctx.url).port+'/mcp';
  fs.writeFileSync(path.join(ctx.root,'.claude.json'),JSON.stringify({mcpServers:{demo:{type:'http',url}}}));
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],'codex');
  const roots={env:ctx.env,home:ctx.home,inheritUserEnv:true};
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir,undefined,'codex',undefined,roots)();
  t.after(()=>gw.dispose());
  t.mock.method(require('node:dns'),'lookup',(host,opts,cb)=>{
    process.nextTick(()=>opts.all?cb(null,[{address:'127.0.0.1',family:4}]):cb(null,'127.0.0.1',4));
  });
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  await gw._request(gw.front,sid,{id:2,method:'tools/call',params:{name:'discover',arguments:{server:'demo'}}},reply);
  assert.equal(ctx.events[0]?.route,url);
  for(const key of keys){assert.equal(ctx.env[key],undefined);assert.equal(gw.env[key],undefined);}
});

for(const agent of ['dsh','codex'])test('网址工具的重复调用保护仅限 DSH，按会话隔离 '+agent,async t=>{
  const ctx=await setup(t);
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],agent);
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir,undefined,agent)();
  t.after(()=>gw.dispose());
  gw.authorize=()=>true;
  let sid,id=0;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  const init=()=>gw._request(gw.front,'',{id:++id,method:'initialize',params:{}},reply);
  const call=(name,extra)=>gw._request(gw.front,sid,{id:++id,method:'tools/call',
    params:{name,arguments:{server:'demo',...extra}}},reply);
  const run=args=>call('invoke',{tool:'save',args});
  await init();
  await call('discover');
  await run({x:1,y:2});
  await run({y:2,x:1});
  let approvals=0;
  gw.authorize=()=>{approvals++;return true;};
  for(const client of gw.httpClients.values())client.stop();
  gw.httpClients.clear();
  const third=await run({x:1,y:2});
  if(agent==='dsh')assert.equal(approvals,0,'闲置连接释放后不再询问重复调用');
  if(agent==='dsh')assert.match(third.result.content[0].text,/重复/);
  else assert.equal(third.result.content[0].text,'ok');
  await init();
  assert.equal((await run({x:1,y:2})).result.content[0].text,'ok');
  assert.equal(ctx.events.filter(x=>x.method==='tools/call').length,agent==='dsh'?3:4);
});

test('仅 SOCKS 代理时返回明确的类型提示，不回显地址或凭据',async t=>{
  const ctx=await setup(t);
  ctx.env.ALL_PROXY='socks5://demo:secret@127.0.0.1:1';
  fs.writeFileSync(path.join(ctx.root,'.claude.json'),JSON.stringify({mcpServers:{demo:{type:'http',url:'https://public.invalid/mcp'}}}));
  assignTools(ctx,[{name:'demo',source:'claude',enabled:true}],'dsh');
  const gw=sessionFactory(ctx.env,ctx.root,[],ctx.dataDir)();
  t.after(()=>gw.dispose());
  let sid;
  const reply={setHeader(k,v){sid=v;},onAbort(){}};
  await gw._request(gw.front,'',{id:1,method:'initialize',params:{}},reply);
  const result=await gw._request(gw.front,sid,{id:2,method:'tools/call',params:{name:'discover',arguments:{server:'demo'}}},reply);
  assert.match(result.result.content[0].text,/当前代理类型不支持/);
  assert.doesNotMatch(JSON.stringify(result),/secret|127\.0\.0|public\.invalid|启动命令/);
});
