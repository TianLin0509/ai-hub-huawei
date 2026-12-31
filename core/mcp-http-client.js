'use strict';

// One Streamable HTTP session per downstream session and server. Never retry
// tools/call: the server may have executed it before a connection was lost.
const {randomUUID,createHash}=require('node:crypto');
// Only keep a bounded, in-memory hint for an exact connection. Neither
// authentication challenges nor response text may reach UI or diagnostics.
const loginRequired=new Set();
const loginNotice='这个服务需要登录授权';
const connectionKey=config=>createHash('sha256').update(JSON.stringify([
  config.url,Object.entries(config.headers||{}).sort()
])).digest('hex');
function httpNotice(config){
  return loginRequired.has(connectionKey(config)) ? loginNotice : '';
}
const {validateHeaderName,validateHeaderValue}=require('node:http');
const tls=require('node:tls');
// Select a proxy for this service only. Never alter the application's
// global agent or inherit unrelated credentials into the agent options.
function serviceAgent(url,env) {
  const endpoint=new URL(url);
  const secure=endpoint.protocol==='https:';
  const client=secure?require('node:https'):require('node:http');
  const direct=()=>new client.Agent({keepAlive:false,proxyEnv:{}});
  const candidates=[...(secure?[env.https_proxy,env.HTTPS_PROXY]:[env.http_proxy,env.HTTP_PROXY]),
    env.all_proxy,env.ALL_PROXY,...(secure?[env.http_proxy,env.HTTP_PROXY]:[])];
  const proxy=candidates.map(x=>String(x||'').trim())
    .map(x=>/^(?:\[[\da-f:]+\]|[a-z0-9._-]+):\d+\/?$/i.test(x)?'http://'+x:x)
    .find(x=>/^https?:\/\//i.test(x)&&URL.canParse(x));
  if(!candidates.some(x=>String(x||'').trim()))return direct();
  const host=endpoint.hostname.replace(/^\[|\]$/g,'').replace(/\.$/,'');
  const net=require('node:net');
  const family=net.isIP(host);
  if(host==='localhost'||host.endsWith('.localhost')||host.endsWith('.local')||
     (!family && !host.includes('.')) || require('./intranet-address').isIntranetIPv4(host) ||
     (family===4 && host.startsWith('169.254.')) ||
     (family===6 && /^(?:fe[89ab]|f[cd]|::1$|::$)/i.test(host)))return direct();
  const network=require('./company-network-env');
  const route={NO_PROXY:env.NO_PROXY,no_proxy:env.no_proxy};
  network.applyCompanyNoProxy(route);
  const bypass=[route.no_proxy,route.NO_PROXY,...network.fallbackNoProxy()].filter(Boolean).join(',');
  // The Node agent handles hosts, ports, wildcards and ranges but not CIDR.
  if(family){
    const block=new net.BlockList();
    const type=family===4?'ipv4':'ipv6';
    for(const item of bypass.split(',')){
      const [ip,bits]=item.trim().split('/');
      if(net.isIP(ip)===family && /^\d+$/.test(bits) && Number(bits)<=(family===4?32:128))
        block.addSubnet(ip,Number(bits),type);
    }
    if(block.check(host,type))return direct();
  }
  if(!proxy){
    if(bypass.split(',').some(rule=>rule.trim()==='*'))return direct();
    throw Object.assign(Error('当前代理类型不支持'),{code:'MCP_UNSUPPORTED_PROXY'});
  }
  const agent=new client.Agent({keepAlive:false,proxyEnv:{HTTP_PROXY:proxy,HTTPS_PROXY:proxy,NO_PROXY:bypass}});
  if(secure){
    // Until CONNECT succeeds Node has not assigned this socket to ClientRequest.
    // Bind cancellation to that socket only, never to concurrent calls.
    const connect=agent.createConnection;
    agent.createConnection=function(options,done){
      const {handshakeSignal,...rest}=options;
      let listener;
      const socket=connect.call(this,rest,(error,stream)=>{
        listener?.[Symbol.dispose]();
        done(error,stream);
      });
      if(socket && handshakeSignal){
        listener=require('node:events').addAbortListener(handshakeSignal,()=>{
          if(!socket.destroyed)socket.destroy(Object.assign(Error('cancelled'),{name:'AbortError',code:'ABORT_ERR'}));
        });
        socket.once('close',()=>listener[Symbol.dispose]());
      }
      return socket;
    };
  }
  return agent;
}
// Scope the additional roots to this connection. Do not change the trust
// store or timeout policy for other traffic in the main process.
function request(url,{method,headers,signal,body},agent){
  return new Promise((resolve,reject)=>{
    const endpoint=new URL(url);
    const secure=endpoint.protocol==='https:';
    const options={method,headers,signal,agent};
    if(secure){
      options.handshakeSignal=signal;
      options.rejectUnauthorized=true;
      if(tls.getCACertificates)options.ca=[...new Set([...tls.getCACertificates('default'),...tls.getCACertificates('system')])];
    }
    const client=secure?require('node:https'):require('node:http');
    const req=client.request(endpoint,options,res=>{
      const status=res.statusCode;
      resolve({status,ok:status>=200&&status<300,headers:{get:name=>res.headers[name.toLowerCase()]},body:res});
    });
    req.once('error',reject);
    req.end(body);
  });
}
const reserved=/^(?:host|connection|transfer-encoding|content-length|upgrade|accept|content-type|mcp-session-id|mcp-protocol-version|proxy-authorization)$/i;

function validHttp(cfg){
  if(cfg.transport!=='streamable-http'||typeof cfg.url!=='string'||cfg.oauth||cfg.command!=null)return false;
  try{
    const url=new URL(cfg.url);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.hash)return false;
    if(cfg.headers!=null&&(typeof cfg.headers!=='object'||Array.isArray(cfg.headers)))return false;
    const seen=new Set();
    for(const [name,value] of Object.entries(cfg.headers||{})){
      if(reserved.test(name)||seen.has(name.toLowerCase())||typeof value!=='string')return false;
      validateHeaderName(name);
      validateHeaderValue(name,value);
      seen.add(name.toLowerCase());
    }
    return true;
  }catch{return false;}
}

async function receive(response,id,changed){
  const type=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const sse=type==='text/event-stream';
  if(!response.body||(!sse&&type!=='application/json'))throw Error('invalid MCP response');
  const decoder=new TextDecoder();
  let buffer='',size=0;
  function parse(text){
    const msg=JSON.parse(text);
    if(msg?.jsonrpc!=='2.0')throw Error('invalid MCP message');
    if(msg.method==='notifications/tools/list_changed')changed();
    if(msg.id===id && !msg.method && msg.result && !msg.error)return msg.result;
    if(msg.id===id && msg.error)throw Error('MCP request rejected');
  }
  for await(const chunk of response.body){
    size+=chunk.length;
    if(size>16*1024*1024)throw Error('MCP response too large');
    buffer+=decoder.decode(chunk,{stream:true});
    if(!sse)continue;
    let end;
    while((end=/\r?\n\r?\n/.exec(buffer))){
      const event=buffer.slice(0,end.index);
      buffer=buffer.slice(end.index+end[0].length);
      const data=event.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
      if(data){
        const result=parse(data);
        if(result)return result;
      }
    }
  }
  if(!sse){
    const result=parse(buffer+decoder.decode());
    if(result)return result;
  }
  throw Error('incomplete MCP response');
}

class HttpClient {
  constructor(config,changed,env={}){
    if(!validHttp(config))throw Error('invalid MCP address');
    Object.defineProperty(this,'config',{value:config});
    Object.defineProperty(this,'agent',{value:serviceAgent(config.url,env)});
    this.changed=changed;
    this.pending=new Map();
    this.closed=false;
    this.active=0;
  }
  async send(method,params,timeout,key){
    if(this.closed)throw Error('closed');
    const ctrl=new AbortController();
    const id=method==='notifications/initialized'?undefined:randomUUID();
    const headers={...this.config.headers,Accept:'application/json, text/event-stream','Content-Type':'application/json'};
    if(this.version)headers['MCP-Protocol-Version']=this.version;
    if(this.token)headers['Mcp-Session-Id']=this.token;
    const pendingKey=key??randomUUID();
    const cancel=()=>{
      if(ctrl.signal.aborted)return;
      ctrl.abort();
      if(method==='tools/call'){
        const body=JSON.stringify({jsonrpc:'2.0',method:'notifications/cancelled',params:{requestId:id}});
        request(this.config.url,{method:'POST',headers,body,signal:AbortSignal.timeout(3000)},this.agent)
          .then(r=>r.body.destroy()).catch(()=>{ /* Cancellation cannot prove non-execution. */ });
      }
    };
    const timer=timeout>0?setTimeout(cancel,timeout):null;
    this.pending.set(pendingKey,{cancel});
    try{
      const response=await request(this.config.url,{method:'POST',headers,signal:ctrl.signal,
        body:JSON.stringify({jsonrpc:'2.0',id,method,params})},this.agent);
      if(!response.ok){
        response.body.destroy();
        if(response.status===401 || response.headers.get('www-authenticate')!==undefined){
          const key=connectionKey(this.config);
          loginRequired.add(key);
          if(loginRequired.size>256)loginRequired.delete(loginRequired.values().next().value);
          throw Object.assign(Error(loginNotice),{code:'MCP_LOGIN_REQUIRED'});
        }
        if(response.status===404)this.stop();
        throw Error('MCP connection rejected');
      }
      if(!id){response.body.destroy();return;}
      if(loginRequired.size)loginRequired.delete(connectionKey(this.config));
      const result=await receive(response,id,this.changed);
      if(this.closed)throw Error('closed');
      if(method==='initialize'){
        if(!['2025-11-25','2025-06-18','2025-03-26'].includes(result.protocolVersion))throw Error('unsupported MCP version');
        this.version=result.protocolVersion;
        this.token=response.headers.get('mcp-session-id');
      }
      return result;
    }finally{
      ctrl.abort();
      this.pending.delete(pendingKey);
      clearTimeout(timer);
    }
  }
  async ensure(){
    if(this.closed)throw Error('closed');
    if(!this.ready)this.ready=(async()=>{
      await this.send('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'hubtools',version:'1'}},15000);
      await this.send('notifications/initialized',{},10000);
    })().catch(err=>{this.stop();throw err;});
    return this.ready;
  }
  cancel(key){this.pending.get(key)?.cancel();}
  stop(){
    if(this.closed)return;
    this.closed=true;
    clearTimeout(this.idle);
    for(const item of this.pending.values())item.cancel();
    if(this.token){
      const headers={...this.config.headers,'Mcp-Session-Id':this.token,'MCP-Protocol-Version':this.version};
      request(this.config.url,{method:'DELETE',headers,signal:AbortSignal.timeout(3000)},this.agent)
        .then(r=>r.body.destroy()).catch(()=>{ /* Best effort, credentials must never enter logs. */ });
    }
  }
}
module.exports={HttpClient,validHttp,httpNotice,loginNotice};
