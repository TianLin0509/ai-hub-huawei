'use strict';
// Run with node scripts/dsh-parity.cjs <absolute path to dsh lib/bin.js>.
// Measures the ACP backend only. It does not exercise desktop controls or rendering.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { setTimeout: pause } = require('node:timers/promises');
const { AcpClient } = require('../main/acp-client');

if (process.argv[2] === '--fixture') {
  const [audit, label] = process.argv.slice(3);
  const record = event => fs.appendFileSync(audit, label + ':' + event + '\n');
  fs.appendFileSync(audit+'.pids',label+':'+process.pid+'\n');
  record('start');
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params } = JSON.parse(line);
    if (id == null) return;
    let result = {};
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: label, version: '1' } };
    if (method === 'tools/list') result = { tools: [{ name: label + '_check', description: 'Check fixture',
      inputSchema: { type: 'object', properties: {} } }] };
    if (method === 'tools/call' && params.name === label + '_check') {
      record('call');
      result = { content: [{ type: 'text', text: 'ACK_' + label }] };
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  });
  return;
}

function isolated(home) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(SystemRoot|ComSpec|windir|Path|PATHEXT|SystemDrive|ProgramFiles|NUMBER_OF_PROCESSORS)$/i.test(key)));
  for (const k of ['HOME','USERPROFILE','TEMP','TMP']) env[k] = home;
  for (const k of ['APPDATA','LOCALAPPDATA','CLAUDE_HUB_DATA_DIR','AI_HUB_CLI_TOOLS_DIR']) {
    env[k] = path.join(home, k);
    fs.mkdirSync(env[k]);
  }
  env.DSH_HOME = path.join(home, '.dsh');
  fs.mkdirSync(env.DSH_HOME);
  return env;
}

async function sample(side, entryPath, root) {
  const env = isolated(root);
  const cwd = path.join(root,'project');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd,'AGENTS.md'),'Project marker PARITY_PROJECT_RULE');
  const audit = path.join(root, 'calls');
  const events = () => fs.existsSync(audit) ? fs.readFileSync(audit,'utf8').trim().split('\n') : [];
  const tool = label => ({ transport:'stdio', command:process.execPath, args:[__filename,'--fixture',audit,label] });
  const skill = name => {
    const dir = path.join(env.DSH_HOME,'skills',name);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: '+name+'\ndescription: '+name+' verification\n---\nReturn OK.');
  };
  skill('parity-start');
  const card=process.argv.includes('--card');
  const deny=card && process.argv.includes('--deny');
  const approve=card && process.argv.includes('--approve');
  const cancel=card && process.argv.includes('--cancel-approval');
  const closeLive=card && process.argv.includes('--close-live');
  const waitStopped=async label=>{
    const pids=fs.readFileSync(audit+'.pids','utf8').trim().split('\n')
      .filter(v=>v.startsWith(label+':')).map(v=>Number(v.split(':')[1]));
    const alive=pid=>{try{process.kill(pid,0);return true}catch(e){if(e.code==='ESRCH')return false;throw e}};
    for(let i=0;i<60 && pids.some(alive);i++)await pause(50);
    return {pids,stopped:pids.length>0 && !pids.some(alive)};
  };
  const scoped=card || process.argv.includes('--scoped');
  const empty=card && process.argv.includes('--empty');
  let host, firstClient, otherClient;
  const lazy=(scoped||process.argv.includes('--lazy')) && side==='hub';
  const experiment=(lazy||process.argv.includes('--manager')) && side==='hub';
  let gateway;
  const report = {side, scope:'ACP', experiment, turns:[]};
  let turn, client, stage='setup';
  const server = http.createServer(async (req,res) => {
    let body='';
    for await (const c of req) body+=c;
    if (!req.url.endsWith('/chat/completions') || !turn) return res.end('{"data":[]}');
    const payload=JSON.parse(body);
    const names=(payload.tools||[]).map(t=>t.function?.name||'');
    const direct=names.find(n=>n.endsWith(turn.label+'_check'));
    const discover=names.find(n=>n.endsWith(scoped?'_discover':turn.label+'_discover'));
    const invoke=names.find(n=>n.endsWith(scoped?'_invoke':turn.label+'_invoke'));
    const last=payload.messages.at(-1);
    const selected=last.role==='tool' && JSON.stringify(last.content).includes(turn.label+'_check');
    const connect=card && last.role==='tool' && JSON.stringify(last.content).includes('尚未连接');
    const name=direct||(turn.label==='none'?null:(selected||connect)?invoke:discover);
    if(lazy) (turn.lifecycle??=[]).push(direct?'ready':selected&&invoke?'invoke':discover?'discover':'absent');
    if (!turn.requests++) {
      turn.available=['early','late','control'].filter(label=>names.some(n=>n.endsWith(label+'_check')));
      turn.listed=!!name;
      turn.project=body.includes('PARITY_PROJECT_RULE');
      if(empty)turn.history=payload.messages.slice(0,-1).some(m=>m.role==='user'&&JSON.stringify(m.content).includes('parity-before-add'));
      turn.skills=['parity-start','parity-late'].filter(n=>body.includes(n));
    }
    if (last.role==='tool' && JSON.stringify(last.content).includes('ACK_'+turn.label)) turn.returned=true;
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const write=(delta,finish_reason=null)=>res.write('data: '+JSON.stringify({id:'test',model:'mock-1',
      choices:[{index:0,delta,finish_reason}]})+'\n\n');
    if (name && (turn.requests===1 || ((selected||connect) && turn.requests<=(card?3:2) && turn.lifecycle?.[0]==='discover'))) {
      const server=scoped?{server:turn.label}:{};
      const args=JSON.stringify(name===invoke&&!connect?{...server,tool:turn.label+'_check',args:{}}:server);
      write({role:'assistant',tool_calls:[{index:0,id:'call_'+report.turns.length+'_'+turn.requests,type:'function',function:{name,arguments:args}}]});
      write({},'tool_calls');
    } else {
      write({role:'assistant',content:'PARITY_OK'});
      write({},'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise((ok,no)=>server.once('error',no).listen(0,'127.0.0.1',ok));
  try {
    const baseURL='http://127.0.0.1:'+server.address().port+'/v1';
    const model={provider:'hub-own-api',model:'mock-1'};
    const provider={api:'openai-completions',baseURL,apiKeyEnv:'PARITY_TEST_KEY',models:[{id:model.model,contextWindow:128000,maxTokens:4096}]};
    const configure=servers=>{
      fs.writeFileSync(path.join(env.DSH_HOME,'settings.yaml'),JSON.stringify({
        'agent-default-model':model,'llm-pi-ai':{providers:{[model.provider]:provider}}
      }));
      const insert=Object.entries(servers).map(([serverName,{enabled,...config}])=>({
        id:'test-'+serverName,name:'@deepseek-ai/dsh-mcp-client',disabled:enabled===false,
        config:{serverName,...config}
      }));
      fs.writeFileSync(path.join(env.DSH_HOME,'cordis.patch.yml'),JSON.stringify(insert.length?[{insert}]:[]));
    };
    configure(empty?{}:{early:tool('early')});
    let launch, mcpServers=[];
    stage='profile';
    const started=Date.now();
    if (side==='native') {
      const patch=path.join(root,'model.yaml');
      fs.writeFileSync(patch,JSON.stringify([{id:'llm-pi-ai',config:{providers:{[model.provider]:provider}}},
        {id:'agent-default-model',config:model},{id:'acp',config:model}]));
      launch={command:process.execPath,args:[entryPath,'--profile','acp','--patch',patch],cwd,env:{...env,PARITY_TEST_KEY:'mock'}};
    } else {
      const checkout=require('../core/harness-locator/inner-dsh').checkoutRoot(entryPath);
      const modules=checkout?path.join(checkout,'node_modules'):path.resolve(path.dirname(entryPath),'../../..');
      const inner=checkout?{command:process.execPath,nodeArgs:[],env:{},version:require(path.join(checkout,'package.json')).version}:null;
      const options=require('../core/acp-profiles').buildAcpOptions('deepseek-acp',{
        id:'parity',cwd,dshCardAcp:true,dshCardScope:'a'.repeat(24),dshCliRuntime:{entryPath,modules,...(inner?{inner}:{})},
        ...(deny||approve||cancel?{permissionMode:'default'}:{})
      },{companyCli:true,dshBackend:'api',dshApiBaseUrl:baseURL,dshApiKey:'mock',dshApiModel:model.model,
        acp:{nodePath:process.execPath,providers:{'deepseek-acp':{entryPath}}}},env.CLAUDE_HUB_DATA_DIR,env);
      launch={...options.launch,cwd:options.home};
      mcpServers=options.mcpServers;
      if(card){
        const {DshCardHost,HostedAcpClient}=require('../core/dsh-card-host');
        host=new DshCardHost({scope:'parity',index:0,tag:'parity'});
        host.setLaunch(launch);
        const session=new (require('../core/dsh-card-session').DshCardSession)({...options,defaultMode:null,host,managedByChannel:true});
        if(empty && !process.argv.includes('--manual-resume')){
          try {
            const approvals=[];
            const seen=new Set();
            let replyError=false;
            if(approve)session.on('state',state=>{
              for(const request of state.requests||[]){
                if(seen.has(request.id))continue;
                seen.add(request.id);
                const {toolCall,options=[]}=request.params;
                const title=toolCall?.title;
                const choice=title==='early / early_check'?'always':
                  title==='late / late_check'?'deny':
                  /^启动 MCP 服务并读取工具清单：(early|late)$/.test(title)?'allow':null;
                approvals.push({choice,hasArgs:!!toolCall?.rawInput});
                const outcome=options.some(o=>o.optionId===choice)?
                  {outcome:'selected',optionId:choice}:{outcome:'cancelled'};
                queueMicrotask(()=>session.reply(request.id,{outcome},state.epoch).catch(()=>{replyError=true;}));
              }
            });
            stage='card-start';
            await session.start();
            const original=session.threadId;
            report.firstEndpoint=!!session.client.endpoint;
            const plan=[['parity-before-add','none'],['first service','early']];
            if(approve)plan.push(['repeat allowed','early'],['deny second','late'],['disabled first','early']);
            for(const [operation,label] of plan){
              stage=operation;
              const before=events().length;
              if(operation==='first service')configure({early:tool('early')});
              if(operation==='deny second')configure({early:tool('early'),late:tool('late')});
              if(operation==='disabled first')configure({early:{...tool('early'),enabled:false}});
              turn={operation,label,requests:0,sent:Date.now(),returned:false};
              report.turns.push(turn);
              await session.send(operation);
              if(!await session.waitTurnSettled(20000))throw Error('turn timeout');
              turn.called=events().slice(before).includes(label+':call');
              if(label==='none')report.startsBeforeUse=events();
            }
            report.sameSession=!!original&&session.threadId===original;
            const first=report.turns[1];
            report.coldPass=report.sameSession && !report.firstEndpoint && !report.startsBeforeUse.length &&
              first.history && first.called && first.returned;
            if(approve){
              report.approvals=approvals;
              report.audit=events();
              report.approvalPass=!replyError && approvals.map(a=>a.choice).join()==='always,deny' &&
                approvals[0].hasArgs && approvals[1].hasArgs && report.turns[2].returned &&
                !report.turns[3].called && !report.turns[4].called &&
                report.audit.join()==='early:start,early:call,early:call,late:start' &&
                !session.runtime.requests.length;
              if(!report.approvalPass)process.exitCode=1;
            }
            if(!report.coldPass)process.exitCode=1;
          } finally {try {await session.closeStrict();} finally {await session.kill();}}
          return;
        }
        firstClient=session.options.clientFactory();
        otherClient=new HostedAcpClient(host,{strict:true});
      }else if(scoped){
        const ScopedProbe=require('./dsh-parity-scoped.cjs');
        gateway=new ScopedProbe();
        await gateway.start();
        mcpServers=[gateway.endpoint(env,cwd)];
      }else if (experiment) {
        const file=launch.args[launch.args.indexOf('--patch')+1];
        const patches=JSON.parse(fs.readFileSync(file,'utf8'));
        patches.push({insert:[
          {id:'mcp-manager',name:'@deepseek-ai/dsh-mcp-manager',inject:['credentials']},
          {id:'parity-manager',name:path.join(__dirname,'dsh-parity-manager.mjs'),inject:['mcpManager']}
        ]});
        fs.writeFileSync(file,JSON.stringify(patches));
        launch.env.PARITY_ROOT=root;
        if(lazy){
          const DiscoveryGateway=require('./dsh-parity-lazy.cjs');
          gateway=new DiscoveryGateway();
          await gateway.start();
          launch.env.PARITY_ENDPOINTS=JSON.stringify(Object.fromEntries(['early','late'].map(name=>
            [name,gateway.register({name,config:tool(name),cwd,acct:'fixture',baseEnv:env}).url])));
        }
      }
    }
    client=firstClient||new AcpClient(launch);
    for(const bound of [client,otherClient].filter(Boolean)){
    bound.on('request',m=>{
      (report.approvals??=[]).push(m.method);
      if(cancel)return bound.notify('session/cancel',{sessionId:m.params.sessionId});
      const allow=approve && m.params.options?.find(o=>o.kind==='allow_once');
      bound.respond(m.id,{outcome:allow?{outcome:'selected',optionId:allow.optionId}:{outcome:'cancelled'}});
    });
    bound.on('notification',m=>{
      const u=m.params?.update;
      if (turn && u?.sessionUpdate==='agent_message_chunk' && u.content?.text) {
        turn.firstMs??=Date.now()-turn.sent;
        if (u.content.text.includes('PARITY_OK')) turn.reply=true;
      }
    });
    }
    stage='initialize';
    const init=await client.start();
    report.agent=init.agentInfo?.version;
    if(card)report.bound=!!client.endpoint;
    stage='new';
    let {sessionId}=await client.request('session/new',{cwd,mcpServers},45000);
    report.readyMs=Date.now()-started;
    const ask=async (operation,label)=>{
      stage=operation;
      if(experiment && !scoped){
        const request=path.join(root,'sync');
        fs.writeFileSync(request,String(report.turns.length));
        const start=Date.now();
        while(!fs.existsSync(request+'.done') && Date.now()-start<5000) await pause(20);
        report.sync??=[];
        report.sync.push(JSON.parse(fs.readFileSync(request+'.done','utf8')));
        fs.unlinkSync(request+'.done');
      }
      const before=events().length;
      turn={operation,label,requests:0,sent:Date.now(),returned:false};
      report.turns.push(turn);
      const response=await client.request('session/prompt',{sessionId,prompt:[{type:'text',text:operation}]},35000);
      turn.stop=response.stopReason;
      turn.called=events().slice(before).includes(label+':call');
      delete turn.sent;
    };
    await ask(empty?'parity-before-add':'hello','none');
    report.startsBeforeUse=events().filter(e=>e.endsWith(':start'));
    if(empty) {
      report.firstEndpoint=!!client.endpoint;
      report.resume=!!init.agentCapabilities?.sessionCapabilities?.resume;
      configure({early:tool('early')});
      if(process.argv.includes('--manual-resume')){
        stage='attach';
        client.createSessionTools=require('../core/dsh-session-tools').sessionFactory(env,cwd,mcpServers);
        await client.start();
        stage='close';
        await host.client.request('session/close',{sessionId},10000);
        stage='resume';
        await host.client.request('session/resume',{sessionId,cwd,mcpServers:[...mcpServers,client.endpoint]},30000);
      }
    }
    await ask('check configured tool','early');
    if(empty && (report.firstEndpoint||!turn.history))process.exitCode=1;
    if(deny||cancel){
      report.audit=events();
      report.denialPass=!!report.approvals?.includes('session/request_permission') && events().join()==='early:start';
      if(!report.denialPass)process.exitCode=1;
      return;
    }
    skill('parity-late');
    configure({early:tool('early'),late:tool('late')});
    await ask('check added tool','late');
    if(lazy)await ask('repeat added tool','late');
    if(lazy && (scoped || process.argv.includes('--shared-host'))){
      const first=sessionId;
      const second=path.join(root,'other-project');
      fs.mkdirSync(second);
      if(card){client=otherClient;await client.start();}
      ({sessionId}=await client.request('session/new',{cwd:second,mcpServers:[]},45000));
      await ask('different workspace without configured servers','late');
      report.visibleInOtherSession=turn.listed;
      report.calledFromOtherSession=turn.called&&turn.returned;
      if(card)client=firstClient;
      sessionId=first;
    }
    configure({early:{...tool('early'),enabled:false},late:tool('late')});
    await ask('check disabled tool','early');
    if(card)report.disabledProcess=await waitStopped('early');
    if(closeLive){
      await client.release();
      report.closedProcess=await waitStopped('late');
      report.audit=events();
      if(!report.disabledProcess.stopped || !report.closedProcess.stopped)process.exitCode=1;
      return;
    }
    configure({});
    await ask('check removed tool','late');
    if(card){
      report.activeAfterRemove=client.tools?.upstreams.size;
      report.removedProcess=await waitStopped('late');
      if(!report.disabledProcess.stopped || !report.removedProcess.stopped)process.exitCode=1;
      await client.release();
      report.released=!client.tools;
      client=otherClient;
    }
    if(lazy){
      report.audit=events();
      report.coldPass=!report.startsBeforeUse.length && report.turns.slice(1,3).every(t=>t.called&&t.returned);
      if(!report.coldPass)process.exitCode=1;
      if(scoped && (report.visibleInOtherSession||report.calledFromOtherSession||
        report.turns.slice(-2).some(t=>t.called)||report.audit.filter(t=>t.endsWith(':start')).length!==2))process.exitCode=1;
    }
    stage='positive control';
    const {command,args}=tool('control');
    ({sessionId}=await client.request('session/new',{cwd,mcpServers:[{name:'control',command,args,env:[]}]},45000));
    await ask('explicit session tool','control');
    if(!turn.called || !turn.returned) throw Error('positive control failed');
    if (report.turns.some(t=>!t.reply||!t.requests)) throw Error('missing reply');
  } catch(e) {
    report.failure={stage,type:e.name,code:e.code,site:e.stack?.split('\n')[1]?.replace(/.*[\\/]/,'')};
    process.exitCode=1;
  } finally {
    client?.close();
    if(host){firstClient?.close();otherClient?.close();host.stop();}
    gateway?.shutdownSync();
    server.close();
    server.closeAllConnections();
    console.log(JSON.stringify(report));
    await pause(1000);
  }
}
(async()=>{
  const entry=fs.realpathSync(process.argv[2]);
  const temp=fs.realpathSync(os.tmpdir());
  for (const side of process.argv.some(arg=>['--lazy','--scoped','--card'].includes(arg))?['hub','hub']:['native','hub','hub','native']) {
    const dir=fs.mkdtempSync(path.join(temp,'dsh-parity-'));
    try { await sample(side,entry,dir); }
    finally {
      if(path.dirname(dir)===temp && fs.realpathSync(dir)===dir && path.basename(dir).startsWith('dsh-parity-'))
        fs.rmSync(dir,{recursive:true,maxRetries:4,retryDelay:300});
    }
  }
})().catch(e=>{console.error(e.name,e.code);process.exitCode=1});
