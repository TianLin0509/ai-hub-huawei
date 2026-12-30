'use strict';
// Probe only: synthesize the first list without starting a stdio server.
const {McpGateway}=require('../core/codeagent-mcp-gateway');
class DiscoveryGateway extends McpGateway {
  async _initialize(entry,message,reply) {
    if (!this._cached(entry)) {
      this._storeInit(entry,{protocolVersion:'2025-06-18',capabilities:{tools:{}},
        serverInfo:{name:entry.name,version:'1'}});
      this._storeList(entry,'tools/list',{tools:[{
        name:entry.name+'_discover',description:'Load tools for '+entry.name,
        inputSchema:{type:'object',properties:{}}
      },{
        name:entry.name+'_invoke',description:'Call a tool from the discovered list',
        inputSchema:{type:'object',properties:{tool:{type:'string'},args:{type:'object'}},required:['tool','args']}
      }]});
      entry.front=this._cached(entry).lists['tools/list'];
    }
    return super._initialize(entry,message,reply);
  }
  async _request(entry,sid,message,reply) {
    if(message.method==='server/discover')
      return {jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Method not found'}};
    if(message.method==='tools/list' && entry.front)
      return {jsonrpc:'2.0',id:message.id,result:entry.front};
    if(message.method==='tools/call' && message.params?.name===entry.name+'_invoke'){
      const {tool,args}=message.params.arguments;
      if(!this._cached(entry)?.lists?.['tools/list']?.tools?.some(t=>t.name===tool))
        throw Error('Tool not in the current list');
      return super._request(entry,sid,{...message,params:{name:tool,arguments:args}},reply);
    }
    if(message.method!=='tools/call'||message.params?.name!==entry.name+'_discover')
      return super._request(entry,sid,message,reply);
    const up=this._upstream(entry,sid);
    await up.ensure();
    const {result}=await up._call('tools/list',{},5000);
    this._storeList(entry,'tools/list',result);
    return {jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:JSON.stringify(result)}]}};
  }
}
module.exports=DiscoveryGateway;
