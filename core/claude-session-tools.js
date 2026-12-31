'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {SessionTools,sessionFactory}=require('./dsh-session-tools');

// Claude indexes individual MCP schemas itself. Until a server has been used
// advertise only its connection action, never a generic tool dispatcher.
function alias(server,tool,revision){
  const action=tool===null?'connect':'run';
  const suffix=createHash('sha256').update(JSON.stringify([server,tool,revision])).digest('hex').slice(0,12);
  const clean=s=>s.replace(/[^a-zA-Z0-9_-]/g,'_');
  return [action,clean(server).slice(0,13),tool===null?'':clean(tool).slice(0,15),suffix].filter(Boolean).join('_');
}
const fail=id=>({jsonrpc:'2.0',id,result:{isError:true,content:[{type:'text',text:'工具已停用或发生变化，请重新查找。'}]}});

class ClaudeTools extends SessionTools {
  constructor(options){
    super(options);
    this.routes=new Map();
    this.connected=new Map();
  }
  sync(){
    if(this.closed)return;
    this.refresh();
    const routes=new Map();
    this.connected.clear();
    for(const {name:server,key} of this.targets.values()){
      const entry=this.entries.get(key);
      if(!entry.catalog){
        const name=alias(server,null,key);
        routes.set(name,{server,tool:null,schema:{name,description:'连接 '+server+'，加载工具后请使用 Claude 的工具搜索查找该服务的具体工具。',
          inputSchema:{type:'object',properties:{},additionalProperties:false}}});
      }else {
        this.connected.set(alias(server,null,key),{server,tool:null});
        for(const definition of entry.catalog){
        const tool=definition.name;
        const name=alias(server,tool,[key,definition]);
          const {inputSchema,annotations,description}=definition;
          routes.set(name,{server,tool,schema:{inputSchema,annotations,name,description:server+' / '+tool+' '+(description||'')}});
        }
      }
    }
    const changed=this.routes.size!==routes.size||[...routes.keys()].some(name=>!this.routes.has(name));
    this.routes=routes;
    if(changed)this._broadcast(this.front.key,{jsonrpc:'2.0',method:'notifications/tools/list_changed'});
  }
  _refreshLists(up,methods){
    super._refreshLists(up,methods);
    if(methods.includes('tools/list'))this.sync();
  }
  validateRoute(message,entry){
    const {server,tool}=message.params.arguments;
    const definition=entry.catalog?.find(d=>d.name===tool);
    return message.route===alias(server,tool??null,tool===undefined?entry.key:[entry.key,definition]);
  }
  async _request(entry,sid,msg,reply){
    const {id,method,params}=msg;
    if(this.closed||entry!==this.front)return fail(id);
    if(method==='initialize'){
      const response=await super._request(entry,sid,msg,reply);
      response.result.capabilities.tools.listChanged=true;
      return response;
    }
    if(method!=='tools/list'&&method!=='tools/call')return super._request(entry,sid,msg,reply);
    if(!this.sessions.has(sid))return fail(id);
    try{
      this.sync();
      if(method==='tools/list')return {jsonrpc:'2.0',id,result:{tools:[...this.routes.values()].map(r=>r.schema)}};
      const route=this.routes.get(params.name)||this.connected.get(params.name);
      if(!route||this.readOnly())return fail(id);
      if(this.connected.has(params.name))return {jsonrpc:'2.0',id,result:{content:[
        {type:'text',text:'已连接，请用工具搜索查找 '+route.server+' 的具体工具。'}]}};
      const {server,tool}=route;
      const args=tool===null?{server}:{server,tool,args:params.arguments??{}};
      const response=await super._request(entry,sid,{...msg,route:params.name,params:{name:'invoke',arguments:args}},reply);
      this.sync();
      return response;
    }catch{return fail(id);}
  }
}

async function attachClaudeTools(session,launchArgs){
  const {env,cwd,hubDataDir,unifiedMcpContext:context}=session.options;
  if(!context)return null;
  const factory=sessionFactory(env,cwd,context.existing,hubDataDir,undefined,'claude',ClaudeTools,context.sourceRoots);
  if(!factory)return null;
  const gateway=factory();
  gateway.readOnly=()=>session.closed||session.cancellation||session.runtime.permissionMode==='plan';
  // Each real call already uses a distinct native Claude permission rule.
  // A changed command must also be confirmed in bypass mode.
  gateway.authorize=card=>!gateway.readOnly()&&(!card.forceConfirmation||confirmLaunch(session,card));
  try{
    const {url}=await gateway.connect();
    gateway.sync();
    const config=JSON.stringify({mcpServers:{hubtools:{type:'http',url}}});
    const index=launchArgs.indexOf('--mcp-config');
    if(index<0)launchArgs.push('--mcp-config',config);
    else launchArgs.splice(index+1,0,config);
    return gateway;
  }catch(error){gateway.dispose();throw error;}
}

function confirmLaunch(session,{title,signal}){
  if(signal.aborted||session.closed)return false;
  return new Promise(resolve=>{
    const id=randomUUID();
    const request={id,submissionId:session.active?.submissionId||null,epoch:session.runtime.epoch,
      method:'claude/requestApproval',params:{toolName:title,suggestions:[]},raw:{input:{},tool_name:title}};
    const finish=allow=>{
      clearTimeout(timer);
      signal.removeEventListener('abort',abort);
      session.toolConfirmations.delete(id);
      const requests=session.runtime.requests.filter(r=>r!==request);
      const current=requests.length<session.runtime.requests.length && request.epoch===session.runtime.epoch &&
        request.submissionId===(session.active?.submissionId||null);
      if(requests.length<session.runtime.requests.length)
        session.update({requests,...(current&&!requests.length?{state:session.active?'running':'idle'}:{})});
      resolve(allow&&current&&!session.closed&&!session.cancellation&&session.runtime.permissionMode!=='plan');
    };
    const abort=()=>finish(false);
    const timer=setTimeout(abort,120000);
    signal.addEventListener('abort',abort,{once:true});
    session.toolConfirmations??=new Map();
    session.toolConfirmations.set(id,finish);
    session.update({state:'waiting',requests:[...session.runtime.requests,request]});
  });
}
async function refreshClaudeTools(session){
  if(session.claudeTools)return session.claudeTools.sync();
  if(!session.options.unifiedMcpContext||session.closed||session.reconnecting||session.reconnectPending)return;
  if(session.toolMount)return session.toolMount;
  const client=session.client;
  const current=()=>!session.closed&&!session.reconnecting&&!session.reconnectPending&&client===session.client&&!client.failure;
  session.toolMount=(async()=>{
    const args=[];
    const gateway=await attachClaudeTools(session,args);
    if(!gateway)return;
    try{
      if(!current())return;
      const servers=JSON.parse(args[1]).mcpServers;
      const result=await client.control({subtype:'mcp_set_servers',servers},30000);
      if(!current())return;
      if(!result?.added?.includes('hubtools')||result.errors?.hubtools)throw Error('工具连接未成功');
      session.claudeTools=gateway;
    }finally{if(session.claudeTools!==gateway)gateway.dispose();}
  })();
  try{await session.toolMount;}finally{session.toolMount=null;}
}
module.exports={attachClaudeTools,refreshClaudeTools,ClaudeTools};
