'use strict';
// One ACP session owns this endpoint. Its two tool schemas never change.
const {McpGateway}=require('../core/codeagent-mcp-gateway');
const {readNativeMcp}=require('../core/dsh-native-mcp');
const {randomUUID}=require('node:crypto');
const result=(id,value)=>({jsonrpc:'2.0',id,result:value});
const text=(id,data,error=false)=>result(id,{isError:error,content:[{type:'text',text:JSON.stringify(data)}]});
const tools=['discover','invoke'].map(name=>({
  name,description:name==='discover'?'List services, or inspect the tools of one service':'Call a discovered tool',
  inputSchema:{type:'object',properties:{server:{type:'string'},...(name==='invoke'?
    {tool:{type:'string'},args:{type:'object'}}:{})},required:name==='invoke'?['server','tool','args']:[]}
}));
class ScopedProbe extends McpGateway {
  endpoint(env,cwd){
    const key=randomUUID();
    this.entries.set(key,{key,env,cwd,name:'probe',scoped:true,seen:new Map()});
    return {type:'http',name:'hubtools',headers:[],url:this.base+'/s/'+key};
  }
  async _request(entry,sid,m,reply){
    if(!entry.scoped)return super._request(entry,sid,m,reply);
    if(m.method==='initialize'){
      const id=randomUUID();
      this.sessions.set(id,{key:entry.key,streams:new Set(),at:Date.now()});
      reply.setHeader('Mcp-Session-Id',id);
      return result(m.id,{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'probe',version:'1'}});
    }
    if(m.method==='ping')return result(m.id,{});
    if(m.method==='tools/list')return result(m.id,{tools});
    if(m.method!=='tools/call')return {jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'Method not found'}};
    const {servers}=readNativeMcp(entry.env.DSH_HOME);
    const {server,tool,args}=m.params.arguments;
    if(!server)return text(m.id,[...servers.values()].filter(s=>s.enabled).map(s=>s.name));
    const row=servers.get(server);
    if(!row?.enabled || row.options.transport!=='stdio')return text(m.id,'Unavailable',true);
    const {key}=this.register({name:row.name,acct:entry.key,config:row.options,cwd:entry.cwd,baseEnv:entry.env});
    const target=this.entries.get(key);
    target.isolate=true;
    if(m.params.name==='discover'){
      const up=this._upstream(target,sid);
      await up.ensure();
      const list=await up._call('tools/list',{},5000);
      entry.seen.set(key,list.result.tools.map(t=>t.name));
      return text(m.id,list.result.tools);
    }
    if(m.params.name!=='invoke'||!entry.seen.get(key)?.includes(tool))return text(m.id,'Not discovered',true);
    return super._request(target,sid,{...m,params:{name:tool,arguments:args}},reply);
  }
}
module.exports=ScopedProbe;
