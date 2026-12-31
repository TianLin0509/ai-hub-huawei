'use strict';

const {isDeepStrictEqual}=require('node:util');
const {randomUUID}=require('node:crypto');
const {sessionFactory}=require('./dsh-session-tools');

// A native approval arrives before the HTTP call. Match the call against
// the actual live server, schema object and arguments, never just "invoke".
class CodexToolApprovals {
  constructor(gateway,currentTurn,timeout=120000,fullAccess=()=>false){
    this.gateway=gateway;
    this.currentTurn=currentTurn;
    this.fullAccess=fullAccess;
    this.timeout=timeout;
    this.waiting=new Map();
    this.tickets=new Set();
    this.confirmations=new Map();
    gateway.consumeApproval=intent=>this.consume(intent);
    gateway.blocked=()=>!this.currentTurn();
  }
  inspect(msg){
    const p=msg.params;
    if(msg.method!=='mcpServer/elicitation/request'||p?.serverName!=='hubtools')return null;
    const meta=p._meta;
    if(!p.turnId || p.turnId!==this.currentTurn() || meta?.tool_name!=='invoke')return {reject:true};
    let input=meta.tool_params;
    if(typeof input==='string'){
      try { input=JSON.parse(input); } catch { return {reject:true}; }
    }
    let intent;
    try{
      this.gateway.refresh();
      intent=this.gateway.describeInvocation(input);
    }catch{return {reject:true};}
    if(!intent || this.waiting.has(msg.id))return {reject:true};
    const {title,kind,rawInput,remember}=intent.card;
    const options=[{optionId:'allow',name:'允许一次',kind:'allow_once'},
      ...(remember?[{optionId:'always',name:'本会话始终允许此工具',kind:'allow_always'}]:[]),
      {optionId:'deny',name:'拒绝',kind:'reject_once'}];
    const bypass=!intent.approved && !intent.card.forceConfirmation && this.fullAccess()===true;
    this.waiting.set(msg.id,{turn:p.turnId,intent,bypass,args:structuredClone(rawInput),until:Date.now()+this.timeout});
    return {approved:bypass||!!intent.approved,request:{id:msg.id,method:'session/request_permission',
      params:{threadId:p.threadId,turnId:p.turnId,toolCall:{toolCallId:String(msg.id),title,kind,rawInput},options}}};
  }
  async respond(id,choice,respond){
    const finish=this.confirmations.get(id);
    if(finish){finish(choice==='allow');return;}
    const pending=this.waiting.get(id);
    if(!pending)throw Error('工具审批已失效');
    this.waiting.delete(id);
    const allowed=(choice==='allow'||(choice==='always'&&!pending.intent.connect)) &&
      this.currentTurn()===pending.turn && Date.now()<pending.until;
    if(!allowed)return respond({action:'decline'});
    const ticket={...pending,decision:choice==='always'?'always':true,until:Date.now()+10000};
    this.tickets.add(ticket);
    try {await respond({action:'accept',content:{}});}
    catch(error){this.tickets.delete(ticket);throw error;}
  }
  consume(intent){
    for(const ticket of this.tickets){
      if(ticket.turn!==this.currentTurn()||Date.now()>=ticket.until||
        (ticket.bypass && this.fullAccess()!==true)){this.tickets.delete(ticket);continue;}
      if(ticket.intent.upstream!==intent.upstream || ticket.intent.definition!==intent.definition ||
          !isDeepStrictEqual(ticket.args,intent.card.rawInput))continue;
      this.tickets.delete(ticket);
      return ticket.decision;
    }
    return false;
  }
  configureFullAccess(requestApproval,resolveApproval){
    // Codex never asks for an elicitation in bypass mode. Enforce the
    // changed-command exception inside Hub before the process can start.
    this.gateway.consumeApproval=null;
    this.gateway.authorize=({title,forceConfirmation,signal})=>{
      const turn=this.currentTurn();
      if(!turn || !this.fullAccess() || signal.aborted)return false;
      if(!forceConfirmation)return true;
      if(!requestApproval||!resolveApproval)return false;
      return new Promise(resolve=>{
        const id=randomUUID();
        const finish=allowed=>{
          if(!this.confirmations.delete(id))return;
          clearTimeout(timer);
          signal.removeEventListener('abort',abort);
          resolve(allowed && !signal.aborted && this.currentTurn()===turn && this.fullAccess());
          resolveApproval(id);
        };
        const abort=()=>finish(false);
        const timer=setTimeout(abort,this.timeout);
        this.confirmations.set(id,finish);
        signal.addEventListener('abort',abort,{once:true});
        try{
          if(!requestApproval({id,method:'session/request_permission',params:{turnId:turn,
            toolCall:{toolCallId:id,title,kind:'execute',rawInput:{}},options:[
              {optionId:'allow',name:'允许一次',kind:'allow_once'},
              {optionId:'deny',name:'拒绝',kind:'reject_once'}]}}))abort();
        }catch{abort();}
      });
    };
  }
  clear(){
    for(const finish of this.confirmations.values())finish(false);
    this.waiting.clear();
    this.tickets.clear();
  }
  dispose(){
    this.clear();
    this.gateway.dispose();
  }
}

async function openCodexTools({env,cwd,dataDir,existing,fullAccess,currentTurn,sourceRoots,requestApproval,resolveApproval}){
  const factory=sessionFactory(env,cwd,existing,dataDir,undefined,'codex',undefined,sourceRoots);
  if(!factory)return null;
  const gateway=factory();
  const binding=new CodexToolApprovals(gateway,currentTurn,120000,fullAccess);
  try{
    const {url}=await gateway.connect();
    const bypass=binding.fullAccess()===true;
    if(bypass)binding.configureFullAccess(requestApproval,resolveApproval);
    const settings={url,enabled:true,'tools.discover.approval_mode':'approve',
      'tools.invoke.approval_mode':bypass?'approve':'prompt'};
    binding.args=Object.entries(settings).flatMap(([key,value])=>['-c','mcp_servers.hubtools.'+key+'='+JSON.stringify(value)]);
    return binding;
  }catch(error){binding.dispose();throw error;}
}

module.exports={CodexToolApprovals,openCodexTools};
