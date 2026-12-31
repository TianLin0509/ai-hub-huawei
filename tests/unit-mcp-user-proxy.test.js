'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');
const {HttpClient} = require('../core/mcp-http-client');

test('按服务选择用户代理，跳过内网和 NO_PROXY，拒绝重定向', async t => {
  const calls = [];
  async function serve(name) {
    const server = http.createServer((req,res) => {
      calls.push([name,req.url,!!req.headers['proxy-authorization'],req.headers.authorization==='Bearer fixture']);
      req.resume();
      if (req.url.endsWith('/redirect')) res.writeHead(302,{Location:'/other'}).end();
      else res.writeHead(202).end();
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.close();server.closeAllConnections();});
    return server.address().port;
  }
  const port=await serve('direct'), proxy=await serve('proxy');
  t.mock.method(dns,'lookup',(host,opts,cb)=>{
    assert.ok(host.endsWith('.invalid'));
    process.nextTick(()=>opts.all ? cb(null,[{address:'127.0.0.1',family:4}]) : cb(null,'127.0.0.1',4));
  });
  const env={HTTP_PROXY:'http://user:fixture@127.0.0.1:'+proxy,NO_PROXY:'.internal.invalid'};
  const send=async (host,path='/probe')=>{
    const c=new HttpClient({url:'http://'+host+':'+port+path,transport:'streamable-http',headers:{Authorization:'Bearer fixture'}},()=>{},env);
    try { await c.send('notifications/initialized',{},3000); } finally {c.stop();}
  };
  await send('public.invalid');
  await send('api.internal.invalid');
  await send('127.0.0.1');
  await assert.rejects(send('public.invalid','/redirect'));
  assert.deepEqual(calls,[
    ['proxy','http://public.invalid:'+port+'/probe',true,true],
    ['direct','/probe',false,true],['direct','/probe',false,true],
    ['proxy','http://public.invalid:'+port+'/redirect',true,true]
  ]);
});

for(const action of ['timeout','cancel'])test('CONNECT 无响应时关闭握手并结束请求 '+action,async t=>{
  const proxy=http.createServer();
  const sockets=new Set();
  let connected=0, peerEnded=false;
  const closed=Promise.withResolvers();
  const clientReady=new Promise(resolve=>proxy.on('connect',(_,socket)=>{
    connected++;
    sockets.add(socket);
    // Node HTTP servers allow half-open CONNECT sockets. Observe the client's
    // FIN before closing the mock proxy's writable side, or a peer reset.
    socket.once('end',()=>{peerEnded=true;socket.end();});
    socket.on('error',err=>{if(err.code==='ECONNRESET')peerEnded=true;});
    socket.once('close',()=>{sockets.delete(socket);closed.resolve();});
    socket.resume();
    resolve();
  }));
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  const client=new HttpClient({transport:'streamable-http',url:'https://target.invalid/probe'},()=>{},
    {HTTPS_PROXY:'http://127.0.0.1:'+proxy.address().port});
  let timer;
  t.after(()=>{clearTimeout(timer);client.stop();for(const socket of sockets)socket.destroy();proxy.close();});
  const limit=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('CONNECT did not settle')),2500);});
  const outcome=client.send('ping',{},action==='timeout'?700:0,'k').then(()=>false,err=>err.name==='AbortError');
  await Promise.race([clientReady,limit]);
  if(action==='cancel')client.cancel('k');
  assert.equal(await Promise.race([outcome,limit]),true);
  await Promise.race([closed.promise,limit]);
  assert.equal(peerEnded,true);
  assert.equal(connected,1);
  assert.equal(sockets.size,0);
  assert.equal(client.pending.size,0);
});

test('跳过无效代理候选，保留动态内网免代理表和明确直连',async t=>{
  const network=require('../core/company-network-env');
  t.mock.method(network,'applyCompanyNoProxy',env=>{env.NO_PROXY='.managed.invalid';});
  const values=[];
  const server=http.createServer((req,res)=>{values.push(req.url);req.resume();res.writeHead(202).end();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.close();server.closeAllConnections();});
  t.mock.method(dns,'lookup',(host,opts,cb)=>process.nextTick(()=>opts.all?
    cb(null,[{address:'127.0.0.1',family:4}]):cb(null,'127.0.0.1',4)));
  const port=server.address().port;
  const env={http_proxy:' ',HTTP_PROXY:'socks5://127.0.0.1:1',ALL_PROXY:'http://127.0.0.1:'+port};
  for(const host of ['example.invalid','a.managed.invalid','127.0.0.1']){
    const client=new HttpClient({url:'http://'+host+':'+port+'/a',transport:'streamable-http'},()=>{},env);
    try{await client.send('notifications/initialized',{},2000);}finally{client.stop();}
  }
  assert.deepEqual(values,['http://example.invalid:'+port+'/a','/a','/a']);
});

test('不带协议的代理地址按 HTTP 使用，代理端收到完整的目标地址',async t=>{
  const seen=[];
  const proxy=http.createServer((req,res)=>{seen.push(req.url);req.resume();res.writeHead(202).end();});
  await new Promise(resolve=>proxy.listen(0,'127.0.0.1',resolve));
  t.after(()=>{proxy.close();proxy.closeAllConnections();});
  const url='http://public.invalid/probe';
  const client=new HttpClient({url,transport:'streamable-http'},()=>{},{HTTP_PROXY:'127.0.0.1:'+proxy.address().port});
  try{await client.send('notifications/initialized',{},2000);}finally{client.stop();}
  assert.deepEqual(seen,[url]);
});
