'use strict';
// Real Codex app-server, disposable profile and loopback Responses fixture.
// The simulator learns server/tool identifiers only from tool outputs.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),cp=require('node:child_process'),http=require('node:http');
const {randomBytes}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');
const Gateway=require('./dsh-parity-scoped.cjs');
const temp=fs.realpathSync(os.tmpdir()),bin=fs.realpathSync(process.argv[2]);
async function run(){
 const root=fs.mkdtempSync(path.join(temp,'codex-discovery-')),work=path.join(root,'project'),audit=path.join(root,'audit');
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(k)));
 for(const k of ['HOME','USERPROFILE','TEMP','TMP'])env[k]=root;
 Object.assign(env,{NO_PROXY:'localhost,127.0.0.1',GIT_ALLOW_PROTOCOL:'file',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1'});
 for(const k of ['APPDATA','LOCALAPPDATA','DSH_HOME','CODEX_HOME']){env[k]=path.join(root,k);fs.mkdirSync(env[k])}
 fs.mkdirSync(work);
 const report={version:cp.spawnSync(bin,['--version'],{windowsHide:true,cwd:work,env,encoding:'utf8'}).stdout?.trim(),turns:[]};
 const bound=process.argv.includes('--bound');
 const full=bound && process.argv.includes('--full');
 const negative=bound && process.argv.includes('--negative');
 const policy=bound||process.argv.includes('--policy');
 let currentTurn;
 let gw;
 const label='service'+randomBytes(4).toString('hex');
 const configure=(enabled,changed=false)=>fs.writeFileSync(path.join(env.DSH_HOME,'cordis.patch.yml'),JSON.stringify([
   {insert:[{id:'mcp-server-'+label,name:'@deepseek-ai/dsh-mcp-manager/server',config:{transport:'stdio',serverName:label,
    command:process.execPath,args:[path.join(__dirname,'dsh-parity.cjs'),'--fixture',audit,label,...(changed?['changed']:[])]}}]},
   {id:'mcp-server-'+label,disabled:!enabled}
 ]));
 let p,turn,seq=0;
 const srv=http.createServer(async(req,res)=>{
   let b='';for await(const chunk of req)b+=chunk;
   if(!req.url.endsWith('/responses')||!turn){res.writeHead(404);return res.end('{}')}
   const j=JSON.parse(b);
   const group=j.tools?.find(t=>t.name==='mcp__hubtools'&&t.type==='namespace');
   const names=(group?.tools||j.tools||[]).map(t=>t.name||'');
   const find=suffix=>names.find(n=>n.endsWith(suffix));
   const output=JSON.stringify((j.input||[]).findLast(it=>it.type==='function_call_output')?.output||'');
   const id='r'+(++seq);
   let name,args,action='answer';
   if(turn.mode==='stale'){
    if(!turn.steps.length){
      name=find('invoke');args={server:label,tool:label+'_check',args:{}};action='invoke';
    }else turn.returned=output.includes('ACK_'+label);
   }else if(turn.mode!=='hello'){
    if(!turn.steps.length){name=find('discover');args={};action='list'}
    else if(turn.steps.length===1){
      turn.server=output.match(/service[a-f0-9]{8}/)?.[0];
      if(turn.server){name=find('discover');args={server:turn.server};action='inspect'}
    }else if(policy && turn.steps.length===2 && output.includes('尚未连接')){
      name=find('invoke');args={server:turn.server};action='connect';
    }else if(turn.steps.length===2 || turn.steps.at(-1)==='connect'){
      const tool=output.match(/service[a-f0-9]{8}_check/)?.[0];
      if(tool){name=find('invoke');args={server:turn.server,tool,args:{}};action='invoke'}
    }else turn.returned=output.includes('ACK_'+turn.server);
   }
   turn.steps.push(action);
   if(!name&&action!=='answer')turn.missing=names.filter(n=>n.includes('hubtools'));
   const item=name?{type:'function_call',id:'fc'+id,call_id:'call'+id,name,...(group?{namespace:group.name}:{}),arguments:JSON.stringify(args),status:'completed'}:
     {type:'message',role:'assistant',id:'msg'+id,content:[{type:'output_text',text:'ok'}]};
   res.writeHead(200,{'content-type':'text/event-stream'});
   for(const e of [{type:'response.created',response:{id}},{type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{id,output:[item],usage:{input_tokens:1,output_tokens:1,total_tokens:2}}}])
      res.write('event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n');
   res.end();
 });
 try {
   await new Promise(r=>srv.listen(0,'127.0.0.1',r));
   let url;
   if(bound){
     configure(false);
     const dataDir=path.join(root,'hub');
     require('../core/unified-mcp').setAssignments(dataDir,[{source:'dsh',name:label,agents:['codex']}]);
     gw=await require('../core/codex-session-tools').openCodexTools({env,cwd:work,dataDir,existing:[],
        fullAccess:()=>full,currentTurn:()=>currentTurn,
        requestApproval:r=>{
          turn.changedPrompt=r.params.toolCall.title.includes(label);
          queueMicrotask(()=>gw.respond(r.id,'deny'));
          return true;
        },resolveApproval:()=>{turn.resolved=true;}});
   }else if(policy){
     // This diagnostic uses a DSH gateway with an existing registration.
     configure(true);
     gw=require('../core/dsh-session-tools').sessionFactory(env,work,[])();
     configure(false);
     gw.authorize=({title})=>{
       (report.local??=[]).push(title);
       return title.endsWith(label)||title.endsWith(label+'_check');
     };
     ({url}=await gw.connect());
   }else{
     gw=new Gateway();
     await gw.start();
     ({url}=gw.endpoint(env,work));
   }
   fs.writeFileSync(path.join(env.CODEX_HOME,'config.toml'),[
    'model="probe"','model_provider="mock"','mcp_oauth_credentials_store="file"','[features]','plugins=false','[model_providers.mock]','name="mock"',
    'base_url="http://127.0.0.1:'+srv.address().port+'/v1"','wire_api="responses"',
    ...(bound?[]:['[mcp_servers.hubtools]','url="'+url+'"']),
    ...(policy&&!bound?['[mcp_servers.hubtools.tools.discover]','approval_mode="approve"',
      '[mcp_servers.hubtools.tools.invoke]','approval_mode="prompt"']:[])].join('\n'));
   p=cp.spawn(bin,['app-server',...(bound?gw.args:[])],{env,cwd:work,windowsHide:true});
   p.stderr.resume();
   const pending=new Map();let rid=0,completed=0;
   require('node:readline').createInterface({input:p.stdout}).on('line',line=>{
    let m;try{m=JSON.parse(line)}catch{return}
    if(m.method==='turn/started')currentTurn=m.params.turn.id;
    if(m.method==='turn/completed'){completed++;currentTurn=null;if(bound)gw.clear();}
    if(m.method && m.id!=null){
      const allow=m.method==='mcpServer/elicitation/request' && m.params?.serverName==='hubtools';
      const meta=m.params?._meta||{};
      (report.prompts??=[]).push({method:m.method,allow,...(policy?{
        action:turn?.steps.at(-1),fields:Object.keys(m.params||{}),meta:Object.keys(meta),
        hasTool:JSON.stringify(m.params).includes(label+'_check'),hasServer:JSON.stringify(m.params).includes(label)
      }:{})});
      if(bound && allow){
        const review=gw.inspect(m);
        const reply=result=>p.stdin.write(JSON.stringify({id:m.id,result})+'\n');
        const title=review?.request?.params.toolCall.title;
        report.prompts.at(-1).recognized=!!title;
        report.prompts.at(-1).paramType=typeof meta.tool_params;
        report.prompts.at(-1).invokeName=meta.tool_name==='invoke';
        if(!title){
          turn.rejected=review?.reject===true;
          reply({action:'decline'});
        }else {
          const decision=turn.mode==='denied'?'deny':title.endsWith(label+'_check')&&negative?'always':
            title.endsWith(label)||title.endsWith(label+'_check')?'allow':'deny';
          turn.decision=decision;
          gw.respond(m.id,decision,result=>{turn.response=result.action;reply(result);})
          .catch(()=>{report.replyFailed=true;process.exitCode=1;});
        }
      }else p.stdin.write(JSON.stringify({id:m.id,...(allow?{result:{action:'accept',content:{}}}:{error:{code:-32601,message:'Unsupported'}})})+'\n');
    }
    if(!m.method&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
   });
   const rpc=(method,params)=>new Promise((ok,no)=>{
     const id=++rid;const timer=setTimeout(()=>no(Error(method)),15000);
     pending.set(id,m=>{clearTimeout(timer);if(m.error)no(Error(method));else ok(m.result)});
     p.stdin.write(JSON.stringify({id,method,params})+'\n');
   });
   await rpc('initialize',{clientInfo:{name:'test',version:'1'},capabilities:{experimentalApi:true}});
   p.stdin.write('{"method":"initialized"}\n');
   const start=await rpc('thread/start',{cwd:work,...(full?{approvalPolicy:'never',sandbox:'danger-full-access'}:{approvalPolicy:'on-request'})});
   if(full && (start.approvalPolicy!=='never'||start.sandbox?.type!=='dangerFullAccess'))throw Error('unexpected permissions');
   for(const mode of full?['hello','added','disabled','changed']:negative?['hello','denied','added','disabled','stale']:['hello','added','disabled']){
     if(mode!=='hello')configure(['added','denied','changed'].includes(mode),mode==='changed');
     turn={mode,steps:[]};report.turns.push(turn);
     const before=completed;
     await rpc('turn/start',{threadId:start.thread.id,input:[{type:'text',text:mode}]});
     for(let n=0;n<150&&before===completed;n++)await wait(100);
     if(before===completed)throw Error('turn timeout');
     turn.events=fs.existsSync(audit)?fs.readFileSync(audit,'utf8').trim().split('\n').map(v=>v.split(':')[1]):[];
   }
   const [idle,added,disabled]=report.turns.filter(t=>t.mode!=='denied');
   report.pass=idle.events.length===0&&added.returned===true&&added.events.join()==='start,call'&&
    disabled.steps.join()==='list,answer'&&!disabled.server&&!disabled.missing&&disabled.events.join()==='start,call';
   if(full){
     const changed=report.turns[3];
     report.pass=report.pass && !report.prompts?.length && changed.changedPrompt===true &&
       changed.resolved===true && changed.events.join()==='start,call' && !changed.steps.includes('invoke');
   }else if(negative){
     const denied=report.turns[1], stale=report.turns[4];
     report.pass=report.pass && denied.decision==='deny' && denied.response==='decline' &&
       denied.events.join()==='start' && denied.returned===false &&
       added.decision==='always' && added.response==='accept' &&
       stale.rejected===true && stale.returned===false && stale.events.join()==='start,call' &&
       report.prompts?.length===3 && report.prompts.every(p=>p.action==='invoke' && p.hasTool && p.hasServer) &&
       report.prompts.slice(0,2).every(p=>p.recognized);
   }else if(bound)report.pass=report.pass && report.prompts?.length===1 && report.prompts.every(p=>p.recognized&&p.action==='invoke');
   if(!report.pass)process.exitCode=1;
 }catch(e){report.error=e.name;process.exitCode=1}
 finally{
   console.log(JSON.stringify(report));
   if(p&&p.exitCode===null&&p.pid)cp.spawnSync('taskkill.exe',['/PID',String(p.pid),'/T','/F'],{windowsHide:true});
   if(policy)gw?.dispose();else gw?.shutdownSync();
   srv.close();srv.closeAllConnections();await wait(600);
   if(path.dirname(root)===temp&&fs.realpathSync(root)===root&&path.basename(root).startsWith('codex-discovery-'))
     fs.rmSync(root,{recursive:true,maxRetries:4,retryDelay:400});
 }
}
(async()=>{await run();await run()})().catch(e=>{console.error(e.name,e.code);process.exitCode=1});
