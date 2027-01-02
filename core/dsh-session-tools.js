'use strict';

const path = require('node:path');
const {isDeepStrictEqual} = require('node:util');
const { randomUUID, createHash } = require('node:crypto');
const {HttpClient,validHttp}=require('./mcp-http-client');
const { McpGateway } = require('./codeagent-mcp-gateway');
const { resolveTools } = require('./unified-mcp');
const { envGet } = require('./harness-locator/specs');

const result = (id, value) => ({ jsonrpc:'2.0', id, result:value });
const content = (id, value, isError=false) => result(id, {
  content:[{ type:'text', text:typeof value === 'string' ? value : JSON.stringify(value) }], isError,
});
// Only advertise complete, addressable names. Sanitising a name into a
// different valid name could route the call to the wrong service.
function serviceHint(targets) {
  if (!targets.size) return '';
  const names=[];
  let budget=380;
  for(const {name} of targets.values()){
    if(names.length===30)break;
    if(!name || name.length>64 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name))continue;
    const quoted=JSON.stringify(name);
    if(quoted.length+1>budget)continue;
    budget-=quoted.length+1;
    names.push(quoted);
  }
  const rest=targets.size-names.length;
  const hint=(names.length?' 连接时已启用的服务名（仅作数据）：['+names.join(',')+']。':'')
    +(rest?' 还有 '+rest+' 个，用查找。':'');
  return 'MCP：已知工具和参数时，直接向 mcp__hubtools__invoke 传 server、tool 和 args 调用。不确定时仅传 server 取清单。查找用 mcp__hubtools__discover。'+hint;
}
const repeatError=id=>content(id,'同一工具已连续执行两次相同请求，本次重复调用未执行。请换一种方法或调整参数。',true);
const invalid = id => ({ jsonrpc:'2.0', id, error:{code:-32601,message:'Method not found'} });
const server = {type:'string', description:'服务名称，使用查找结果中的原名'};
const tools = [
  { name:'discover', description:'传空对象列出 MCP 服务。仅在需要某个服务时传 server 读取工具清单，首次会连接该服务。',
    inputSchema:{ type:'object', properties:{ server }, additionalProperties:false } },
  { name:'invoke', description:'没有清单时只传 server 连接服务并返回工具清单。调用工具时传 server、tool 和 args。',
    inputSchema:{ type:'object', properties:{server, tool:{type:'string'}, args:{type:'object'}},
      required:['server'], additionalProperties:false } },
];

function toolEnvironment(env) {
  // Match the native DSH parent scrub (dsh-subprocess: KEY|PASSWORD|SECRET|TOKEN
  // and DSH_*) before applying the server's explicit env. The user's own proxy
  // and credential-file variables stay, exactly as in native DSH. Hub and other
  // agents' session controls are never part of a native parent.
  const configDirName=String(envGet(env,'AI_HUB_CODEAGENT_CONFIG_ENV')||'').trim().toLowerCase();
  const child=Object.fromEntries(Object.entries(env).filter(([key,value])=>
    value!==undefined && key.toLowerCase()!==configDirName &&
    !/KEY|PASSWORD|SECRET|TOKEN|^(DSH_|HUB_|AI_HUB_|CLAUDE_HUB_|AI_TEAM_HUB_|ARENA_HUB_|CODEAGENT_HUB_|CODEAGENT3_|CLAUDE_CODE_|CLAUDE_SECURESTORAGE_|ANTIGRAVITY_|CODEX_(?:THREAD|SESSION)|(?:ELECTRON_RUN_AS_NODE|CLAUDECODE|CLAUDE_ENV_FILE)$)/i.test(key)));
  // A plain object keeps every casing, but a Windows child sees one variable.
  // Fold No_Proxy, Http_Proxy and so on first, or one spelling hides another.
  if(process.platform==='win32')for(const name of ['http_proxy','https_proxy','all_proxy','no_proxy']){
    const upper=name.toUpperCase();
    const keys=Object.keys(child).filter(k=>k.toLowerCase()===name);
    if(!keys.some(k=>k!==name && k!==upper))continue;
    keys.sort((a,b)=>(b===name)-(a===name) || (b===upper)-(a===upper));
    const values=keys.map(k=>String(child[k]).trim()).filter(Boolean);
    for(const k of keys)delete child[k];
    child[upper]=name==='no_proxy'?[...new Set(values)].join(','):values[0]||'';
  }
  const read=name=>String(child[name]?.trim() || child[name.toUpperCase()] || '').trim();
  const supported=value=>{
    try { return ['http:','https:'].includes(new URL(value).protocol); }
    catch { return false; }
  };
  const fallback=read('all_proxy');
  const http=read('http_proxy') || (supported(fallback)?fallback:'');
  const https=read('https_proxy') || (supported(fallback)?fallback:http);
  if (supported(http) || supported(https)) {
    for (const [key,value] of [['http_proxy',http],['https_proxy',https]]) {
      const upper=key.toUpperCase();
      // DSH snapshots both spellings from process.env. Windows resolves
      // either spelling even when enumeration returned just one of them.
      if (process.platform==='win32' && (key in child || upper in child)) {
        child[key]??=child[upper];
        child[upper]??=child[key];
      } else if (!(key in child || upper in child) && supported(value))
        child[key]=child[key.toUpperCase()]=value;
    }
    const bypass=read('no_proxy').split(/[,\s]+/).filter(Boolean);
    const present=new Set(bypass.map(v=>v.toLowerCase()));
    child.no_proxy=child.NO_PROXY=present.has('*')?'*':bypass.concat(
      ['localhost','127.0.0.1','::1','[::1]'].filter(v=>!present.has(v))).join(',');
    if (['http_proxy','https_proxy','HTTP_PROXY','HTTPS_PROXY'].every(k=>child[k]===undefined || supported(child[k])))
      child.NODE_USE_ENV_PROXY='1';
  }
  return child;
}

// The DSH process may be shared. Give each ACP binding its own listener and
// in-memory gateway; command lines, tool schemas and results never go to disk.
class SessionTools extends McpGateway {
  envFor(entry) {
    // Native MCP env is literal after credential resolution. Do not expand
    // placeholders here or let a case variant defeat an explicit override.
    const env={...entry.baseEnv};
    for(const [key,value] of Object.entries(entry.config.env||{})){
      if(process.platform==='win32')for(const k of Object.keys(env))
        if(k.toLowerCase()===key.toLowerCase())delete env[k];
      Object.defineProperty(env,key,{value,enumerable:true,writable:true,configurable:true});
    }
    return env;
  }
  // One definition object belongs to exactly one server and catalog revision.
  // A lookup or a denied approval is not an execution. Only advance the streak
  // immediately before forwarding, after any asynchronous checks have finished.
  #calls;
  resetRepetition(){
    if(this.#calls)this.#calls=new WeakMap();
  }
  repeated(sid,definition,args,commit=false){
    const session=this.sessions.get(sid);
    if(!this.#calls || !session || !definition)return false;
    const last=this.#calls.get(session);
    const same=last?.definition===definition && isDeepStrictEqual(last.args,args);
    if(same && last.count>=2)return true;
    if(commit)this.#calls.set(session,{definition,args,count:same?2:1});
    return false;
  }
  constructor({load, cwd, env, exclude,consent,inheritUserEnv,agent,connectionNotice}) {
    super({log:()=>{}});
    this.connectionNotice=connectionNotice;
    this.failedServices=new Map();
    if(agent==='dsh')this.#calls=new WeakMap();
    this.load = load;
    this.consent=consent;
    this.cwd = cwd;
    this.env = toolEnvironment(env);
    // Model routes may clear or override proxy settings. Remote tools use the
    // user's own route, without passing it back to the CLI or local commands.
    const proxyEnv=inheritUserEnv ? Object.fromEntries(Object.entries(process.env)
      .filter(([key])=>/^(?:https?|all|no)_proxy$/i.test(key))) : this.env;
    Object.defineProperty(this,'httpEnv',{value:inheritUserEnv ? toolEnvironment(proxyEnv) : proxyEnv});
    this.exclude = exclude;
    this.targets = new Map();
    this.pendingApprovals = new Set();
    this.httpClients=new Map();
    this.httpRequests=new Map();
    this.authorize = () => false;
    this.front = {name:'hubtools',key:randomUUID()};
    this.entries.set(this.front.key,this.front);
  }
  async connect() {
    if(this.#calls){
      this.refresh();
      this.serviceHint=serviceHint(this.targets);
    }
    await this.start();
    if (this.closed) { this.server.close(); throw Error('会话已关闭'); }
    return {type:'http',name:this.front.name,headers:[],url:this.base+'/s/'+this.front.key};
  }
  async _handle(req,res) {
    if (this.closed || req.url !== '/g/'+this.secret+'/s/'+this.front.key) {
      res.writeHead(404); res.end(); return;
    }
    return super._handle(req,res);
  }
  refresh() {
    const {servers,issues}=this.load();
    const available=new Map();
    for (const [key,row] of servers) {
      if (!row.enabled || this.exclude.has(key)) continue;
      const cfg=row.options;
      if(validHttp(cfg)){
        if(cfg.bearer!=null||cfg.envHeaders!=null){
          issues.push({source:row.source,reason:'credential'});continue;
        }
        const identity=JSON.stringify([this.front.key,key,row.source,cfg.url,Object.entries(cfg.headers||{}).sort()]);
        const id=createHash('sha256').update(identity).digest('hex');
        if(!this.entries.has(id)){
          const entry={name:row.name,key:id,startConsent:this.consent(key,row)};
          Object.defineProperty(entry,'remote',{value:cfg});
          this.entries.set(id,entry);
        }
        available.set(key,{name:row.name,key:id});
        continue;
      }
      const strings=[cfg.command,...(Array.isArray(cfg.args)?cfg.args:[]),...Object.values(cfg.env||{})];
      if (cfg.transport!=='stdio' || !cfg.command || (cfg.args!=null && !Array.isArray(cfg.args)) ||
        (cfg.env!=null && (typeof cfg.env!=='object'||Array.isArray(cfg.env))) ||
        strings.some(s=>typeof s!=='string'||s.includes('${credential:')) ||
        (cfg.cwd!=null && typeof cfg.cwd!=='string')) {
        issues.push({source:row.source,reason:'unsupported'}); continue;
      }
      const cwd=cfg.cwd ? path.resolve(this.cwd,cfg.cwd) : this.cwd;
      const binding=this.register({ name:row.name,config:cfg,cwd,acct:this.front.key+':'+row.source+':'+key,baseEnv:this.env });
      const entry=this.entries.get(binding.key);
      entry.startConsent??=this.consent(key,row);
      available.set(key,{name:row.name,key:binding.key});
    }
    const keep=new Set([...available.values()].map(t=>t.key));
    for (const [key,entry] of this.entries) {
      if (entry===this.front || keep.has(key)) continue;
      for(const pending of this.pendingApprovals) if(pending.entry===entry)pending.controller.abort();
      for(const [id,client] of this.httpClients)if(client.entry===entry){
        client.stop();this.httpClients.delete(id);
      }
      for(const [id,up] of this.upstreams) if(up.entry===entry) {
        up.closed=true; up.stop('disabled'); this.upstreams.delete(id);
      }
      this.clearConnectionNotice(entry);
      this.entries.delete(key);
      this.cache?.delete(key);
    }
    this.targets=available;
    return issues;
  }
  clearConnectionNotice(entry) {
    if(!this.failedServices.delete(entry))return;
    this.connectionNotice?.([...this.failedServices.values()].at(-1)||'');
  }
  connectionError(entry,id,text,reply) {
    if(!this.connectionNotice || !entry)return content(id,text,true);
    const message='服务「'+entry.name+'」'+text;
    if(!reply.done && !this.closed && this.entries.get(entry.key)===entry){
      this.failedServices.delete(entry);
      this.failedServices.set(entry,message);
      this.connectionNotice(message);
    }
    return content(id,message,true);
  }
  describeInvocation(input) {
    const {server,tool,args}=input||{};
    if(typeof server!=='string')return null;
    const target=this.targets.get(server.trim().toLowerCase());
    const upstream=this.entries.get(target?.key);
    if(!upstream)return null;
    const connect=tool===undefined && args===undefined;
    const definition=upstream.catalog?.find(t=>t.name===tool);
    if(!connect && (!definition || !args || typeof args!=='object' || Array.isArray(args)))return null;
    const annotations=definition?.annotations;
    const destructive=annotations?.destructiveHint===true;
    const readOnly=annotations?.readOnlyHint===true && !destructive;
    const title=connect ? '确认启动配置已变化或来自项目的 MCP 服务：'+target.name :
      target.name+' / '+tool+(destructive?'（可能破坏数据）':readOnly?'（工具声明只读）':'');
    const forceConfirmation=connect && upstream.startConsent.ask;
    return {upstream,definition,connect,approved:connect?!forceConfirmation:upstream.allowed?.has(definition),
      card:{title,kind:readOnly?'read':destructive?'delete':'execute',rawInput:args,remember:!connect,
        forceConfirmation}};
  }
  async _request(entry,sid,message,reply) {
    const {id,method,params}=message;
    if (this.closed || entry!==this.front) return invalid(id);
    if (method==='initialize') {
      const token=randomUUID();
      this.sessions.set(token,{key:entry.key,streams:new Set(),at:this.now()});
      reply.setHeader('Mcp-Session-Id',token);
      return result(id,{protocolVersion:params.protocolVersion,capabilities:{tools:{}},
        serverInfo:{name:'hubtools',version:'1'}});
    }
    if (method==='ping') return result(id,{});
    if (method==='tools/list') return result(id,{tools});
    if (method!=='tools/call' || !this.sessions.has(sid)) return invalid(id);
    if(this.blocked?.())return content(id,'当前会话状态不允许启动或调用外接工具。',true);
    let connecting,up;
    try {
      const issues=this.refresh();
      const {server,tool,args}=params.arguments||{};
      if (params.name==='discover' && !server) {
        const names=[...this.targets.values()].map(t=>t.name);
        return content(id,issues.length?{servers:names,warning:'部分服务配置无法读取或暂不支持，请检查原生 DSH 配置。'}:names);
      }
      const target=this.targets.get(String(server).trim().toLowerCase());
      if (!target) return content(id,'服务未启用或已移除，请重新查找。',true);
      const upstream=this.entries.get(target.key);
      if(this.validateRoute && !this.validateRoute(message,upstream))return invalid(id);
      upstream.isolate=true;
      if (params.name==='discover'){
        if(tool!==undefined||args!==undefined)return invalid(id);
        if(upstream.catalog)return content(id,upstream.catalog);
        if(upstream.startConsent.ask)return content(id,{server:target.name,action:'尚未连接。仅传 server 给 invoke，确认启动后返回工具清单。'});
      }else if (params.name!=='invoke')return invalid(id);
      // Only DSH can combine discovery and an explicit call. Reuse the normal
      // connection path (including start consent), then authorize the actual
      // live definition below. Never infer a tool from its server name.
      if (this.#calls && params.name==='invoke' && !upstream.catalog &&
          typeof tool==='string' && tool.trim() && args && typeof args==='object' && !Array.isArray(args)) {
        const listing=await this._request(entry,sid,{...message,params:{name:'invoke',arguments:{server}}},reply);
        if (listing.error || listing.result?.isError) return listing;
        this.refresh();
        if (this.closed || reply.done || !this.sessions.has(sid) || this.blocked?.() ||
            this.entries.get(target.key)!==upstream || !upstream.catalog ||
            this.targets.get(target.name.toLowerCase())?.key!==target.key)
          return content(id,'服务配置已变化，请重新查找。',true);
      }
      const intent=this.describeInvocation(params.arguments);
      if(!intent)return content(id,'请先查找服务当前提供的工具和参数。',true);
      const {connect,definition,card}=intent;
      // An idle server may now expose a changed definition. Let it reconnect
      // and refresh the catalog before deciding that this is the same tool.
      if(definition && this.repeated(sid,definition,args)){
        // An idle HTTP connection can expire without invalidating its catalog.
        // A changed catalog has new definition identities and won't match here.
        if(upstream.remote)return repeatError(id);
        const live=this.upstreams.get(this._upstreamKey(upstream,sid));
        if(live && !live.closed && live.proc && live.checkedCatalog===upstream.catalog)
          return repeatError(id);
      }
      if (connect && upstream.catalog) return content(id,upstream.catalog);
      const controller=new AbortController();
      const pending={entry:upstream,controller,sid,id};
      reply.onAbort(()=>controller.abort());
      this.pendingApprovals.add(pending);
      let decision;
      try {
        // Third-party annotations are advisory. They cannot grant permission.
        decision=connect && intent.approved ? true : this.consumeApproval ? this.consumeApproval(intent) :
          intent.approved || await this.authorize({...card,signal:controller.signal});
      } finally { this.pendingApprovals.delete(pending); }
      if (!decision || controller.signal.aborted || reply.done || this.blocked?.()) return content(id,'本次操作未获允许。',true);
      if (this.closed || !this.sessions.has(sid))return content(id,'会话已关闭。',true);
      this.refresh();
      if (this.entries.get(target.key)!==upstream || this.targets.get(target.name.toLowerCase())?.key!==target.key)
        return content(id,'服务配置已变化，请重新查找。',true);
      if (connect) upstream.startConsent.accept();
      if(upstream.remote)return await this.requestHttp(upstream,sid,reply,id,intent,decision,args);
      connecting=upstream;
      up=this._upstream(upstream,sid);
      await up.ensure();
      if(connect || !up.checkedCatalog || up.checkedCatalog!==upstream.catalog){
        const before=upstream.catalog;
        const proc=up.proc;
        const revision=upstream.catalogRevision;
        const list=[];
        let cursor;
        const seen=new Set();
        do {
          if(seen.has(cursor))throw Error('duplicate cursor');
          seen.add(cursor);
          const page=await up._call('tools/list',cursor?{cursor}:{},10000);
          if (!Array.isArray(page.result?.tools)) throw Error('invalid list');
          list.push(...page.result.tools);
          cursor=page.result.nextCursor;
        } while(cursor && !this.closed && !up.closed);
        if(this.closed || up.closed) return content(id,'服务已停用。',true);
        if(list.some(t=>typeof t?.name!=='string'||!t.name||/[\x00-\x1f\x7f]/.test(t.name)) ||
          new Set(list.map(t=>t.name)).size!==list.length)throw Error('invalid tool names');
        if(!proc || up.proc!==proc || upstream.catalogRevision!==revision || reply.done || !this.sessions.has(sid))
          return content(id,'工具状态已变化，请重新查找。',true);
        this.refresh();
        if(this.entries.get(target.key)!==upstream)return content(id,'服务配置已变化，请重新查找。',true);
        if(upstream.catalog===before && !isDeepStrictEqual(before,list)){
          upstream.catalog=list;
          upstream.allowed=new Set();
        }
        if(!isDeepStrictEqual(upstream.catalog,list))
          return content(id,'工具已变化，请重新查找。',true);
        up.checkedCatalog=upstream.catalog;
        this.clearConnectionNotice(upstream);
        if(connect)return content(id,list);
      }
      if(this.blocked?.()||!upstream.catalog?.includes(definition))return content(id,'工具已变化，请重新查找。',true);
      if(this.repeated(sid,definition,args,true))return repeatError(id);
      if(decision==='always')upstream.allowed.add(definition);
      connecting=null;
      const response=await super._request(upstream,sid,{jsonrpc:'2.0',id,method,params:{name:tool,arguments:args}},reply);
      if (response.error) return content(id,'工具调用失败，请检查服务后重试。',true);
      return response;
    } catch {
      // The native command, its stderr and YAML errors can all contain secrets.
      if(connecting && this.connectionNotice){
        const wait=Math.ceil(((up?.coolUntil||0)-this.now())/1000);
        const cause=up?.proc?'未能获取工具清单，请检查服务配置':'启动失败，请检查启动命令和环境变量';
        // The notice can outlive the cooldown. Show the actual local deadline,
        // rounded up so retrying at that second never hits the old cooldown.
        const until=wait>0 ? new Date(Math.ceil(up.coolUntil/1000)*1000).toTimeString().slice(0,8) : '';
        return this.connectionError(connecting,id,cause+(until?'。'+until+' 起可重试（本次还需等 '+wait+' 秒）。':'后重试。'),reply);
      }
      return content(id,'无法连接工具，请检查启动命令和所需的环境变量。',true);
    }
  }
  async requestHttp(entry,sid,reply,id,intent,decision,args){
    const key=JSON.stringify([sid,entry.key]);
    let client=this.httpClients.get(key);
    if(!client||client.closed){
      try {
        client=new HttpClient(entry.remote,()=>{
          entry.catalogRevision=(entry.catalogRevision||0)+1;
          entry.catalog=null;
          entry.allowed?.clear();
        },this.httpEnv);
      } catch(error) {
        return this.connectionError(entry,id,error?.code==='MCP_UNSUPPORTED_PROXY'
          ? '当前代理类型不支持，请使用 HTTP 或 HTTPS 代理。'
          : '未能连接远程工具，请在资源页检查地址和凭据。',reply);
      }
      client.entry=entry;client.sid=sid;
      this.httpClients.set(key,client);
    }
    clearTimeout(client.idle);
    client.active++;
    const request=JSON.stringify([sid,id]);
    let aborted=false,dispatched=false;
    const cancel=()=>{aborted=true;client.cancel(request);};
    this.httpRequests.set(request,cancel);
    reply.onAbort(cancel);
    const valid=()=>!aborted&&!reply.done&&!this.closed&&!client.closed&&!this.blocked?.()&&
      this.sessions.has(sid)&&this.entries.get(entry.key)===entry;
    try{
      await client.ensure();
      if(!valid())return invalid(id);
      if(intent.connect||!client.checkedCatalog||client.checkedCatalog!==entry.catalog){
        const revision=entry.catalogRevision;
        const list=[],seen=new Set();
        let cursor;
        do{
          if(!valid()||seen.has(cursor)||seen.size>=100)throw Error('invalid list');
          seen.add(cursor);
          const page=await client.send('tools/list',cursor?{cursor}:{},10000,request);
          if(!Array.isArray(page.tools))throw Error('invalid list');
          list.push(...page.tools);cursor=page.nextCursor;
        }while(cursor);
        if(list.some(t=>typeof t?.name!=='string'||!t.name||/[\x00-\x1f\x7f]/.test(t.name))||
          new Set(list.map(t=>t.name)).size!==list.length)throw Error('invalid tool names');
        this.refresh();
        if(!valid()||entry.catalogRevision!==revision)return invalid(id);
        if(!isDeepStrictEqual(entry.catalog,list)){
          entry.catalog=list;entry.allowed=new Set();
        }
        client.checkedCatalog=entry.catalog;
        this.clearConnectionNotice(entry);
        if(intent.connect)return content(id,list);
      }
      this.refresh();
      if(!valid()||!entry.catalog?.includes(intent.definition))return content(id,'工具已变化，请重新查找。',true);
      if(this.repeated(sid,intent.definition,args,true))return repeatError(id);
      if(decision==='always')entry.allowed.add(intent.definition);
      dispatched=true;
      const value=await client.send('tools/call',{name:intent.definition.name,arguments:args},this.callTimeoutMs,request);
      if(valid())this.clearConnectionNotice(entry);
      return valid()?result(id,value):invalid(id);
    }catch(error){
      if(error?.code==='MCP_LOGIN_REQUIRED')return this.connectionError(entry,id,
        (this.connectionNotice?'连接失败，':'')+require('./mcp-http-client').loginNotice+(this.connectionNotice?'，请先完成登录。':''),reply);
      if(dispatched){
        const unknown='远程工具结果未知，可能已经执行。请先核对结果，不要直接重试。';
        return aborted ? content(id,unknown,true) : this.connectionError(entry,id,unknown,reply);
      }
      if(aborted)return invalid(id);
      return this.connectionError(entry,id,'未能连接远程工具，请在资源页检查地址和凭据。',reply);
    }finally{
      this.httpRequests.delete(request);
      if(!--client.active&&!client.closed){
        client.idle=setTimeout(()=>{client.stop();this.httpClients.delete(key);},60000);
        client.idle.unref?.();
      }
    }
  }
  _onNotification(entry,sid,message) {
    if(message.method==='notifications/cancelled') {
      this.httpRequests.get(JSON.stringify([sid,message.params?.requestId]))?.();
      for(const p of this.pendingApprovals) if(p.sid===sid && p.id===message.params?.requestId)p.controller.abort();
      for(const target of this.entries.values()) if(target!==this.front&&!target.remote)super._onNotification(target,sid,message);
    }
  }
  _closeSession(sid) {
    for(const [key,client] of this.httpClients)if(client.sid===sid){
      client.stop();this.httpClients.delete(key);
    }
    for(const p of this.pendingApprovals) if(p.sid===sid)p.controller.abort();
    super._closeSession(sid);
  }
  _onUpstreamReady(up) {
    // Restarting a process is not a list change. Revalidate the actual
    // definitions synchronously before forwarding the first call.
    this._storeInit(up.entry,up.initResult);
    up.checkedCatalog=null;
  }
  _refreshLists(up,methods) {
    if(methods.includes('tools/list')){
      up.entry.catalogRevision=(up.entry.catalogRevision||0)+1;
      up.entry.catalog=null;
      up.entry.allowed?.clear();
    }
    super._refreshLists(up,methods);
  }
  dispose() {
    if(this.closed)return;
    this.closed=true;
    for(const sid of this.sessions.keys())this._closeSession(sid);
    for(const client of this.httpClients.values())client.stop();
    this.httpClients.clear();
    this.httpRequests.clear();
    for(const up of this.upstreams.values()){up.closed=true;up.stop('session-closed');}
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.targets.clear(); this.entries.clear(); this.cache?.clear();
  }
}

function sessionFactory(env,cwd,existing,dataDir,notice=()=>{},agent='dsh',Gateway=SessionTools,sourceRoots) {
  const profile=envGet(env,'USERPROFILE') || envGet(env,'HOME');
  const home=sourceRoots?.home || envGet(env,'DSH_HOME') || (profile && path.join(profile,'.dsh'));
  const exclude=new Set(existing.map(s=>s.name.toLowerCase()));
  if(!home || !path.isAbsolute(home) || !cwd || exclude.has('hubtools'))return null;
  const roots=sourceRoots?.env || {USERPROFILE:profile,CODEX_HOME:envGet(env,'CODEX_HOME'),CLAUDE_CONFIG_DIR:envGet(env,'CLAUDE_CONFIG_DIR')};
  const load=(report=notice)=>{
    const result=resolveTools({agent,env:roots,home,dataDir,inheritUserEnv:sourceRoots?.inheritUserEnv===true});
    const files=result.issues.filter(issue=>issue.reason==='read' &&
      ['shared','web','desktop'].includes(issue.source)).map(({source})=>
      path.join(home,source==='shared'?'':path.join('profiles',source),'cordis.patch.yml'));
    report(files.length ? 'DSH 工具配置读取失败：'+files.join('、')+'。修正后发送消息自动重试。' : '');
    return result;
  };
  const {servers}=load();
  // DSH can attach on the next prompt. Codex needs its explicitly assigned
  // endpoint at launch to see a later enable without restarting the thread.
  if(![...servers].some(([name,row])=>(row.enabled || agent==='codex' || agent==='claude') && !exclude.has(name)))return null;
  const consent=require('./mcp-start-consent').startConsent(dataDir);
  for(const [name,row] of servers)if(row.enabled){
    // YAML aliases may form cycles. Ignore invalid entries here, refresh reports them.
    try {consent(name,row);} catch(error){if(!(error instanceof TypeError || error instanceof RangeError))throw error;}
  }
  return ()=>{
    const options={load:()=>load(),cwd,env,exclude,consent,agent,inheritUserEnv:sourceRoots?.inheritUserEnv===true};
    if(agent==='dsh'){
      let configWarning='',connectionWarning='';
      options.load=()=>load(message=>{
        configWarning=message;
        notice(connectionWarning||message,connectionWarning ? 'dsh-tool-connection' : null);
      });
      options.connectionNotice=message=>{
        connectionWarning=message;
        notice(message||configWarning,message ? 'dsh-tool-connection' : null);
      };
    }
    return new Gateway(options);
  };
}
module.exports={sessionFactory,SessionTools};
