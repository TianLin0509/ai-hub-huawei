'use strict';
// node tests/perf-20261223-groupchat-open.js [before|after|pilot-check|profile|pty] [skipPairs]
// profile = extra 12-member pair; both processes sampled separately from benchmarks.
// One fresh isolated process per pair. No saved account, external CLI or prompt.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const net = require('node:net'), { randomUUID } = require('node:crypto');
const {launchIsolatedHub, gracefulQuit, _waitMs: sleep} = require('./helpers/hub-launcher');
const {connectFirstPage} = require('./helpers/cdp-client');
const {projectSlugOf} = require('../core/codeagent-transcript-dirs');
const j = JSON.stringify, join = path.join, mode = process.argv[2] || 'main';
// Optional (A/B runner): GC_PERF_TIERS="12" or "4,8,12", GC_PERF_ROUNDS=1, GC_PERF_PROBE=1 (after the switch back,
// record how long until the latest question sits in the top half of the view; never fails the run).
const TIERS = process.env.GC_PERF_TIERS ? process.env.GC_PERF_TIERS.split(',').map(Number) : null;
const ROUNDS = Number(process.env.GC_PERF_ROUNDS || 0), PROBE = process.env.GC_PERF_PROBE === '1';
// A hidden window gets about one animation frame per second (measured: 78, 1007, 1016 ms), so any work deferred
// to the next frame looks seconds late. 'background' keeps the window off-screen and inactive with normal frames.
const WINDOW_MODE = process.env.GC_PERF_WINDOW || 'background';
const temp = os.tmpdir(), out = process.env.GC_PERF_OUT || temp, stamp = Date.now();
const file = join(out, 'gcperf-' + mode + '-' + stamp + '.json');
const result = {mode, pid: process.pid, version:require('../package.json').version, pairs:[]};
const save = () => fs.writeFileSync(file,j(result,null,2));
const mid = 'gc-perf', other = 'gc-elsewhere', priority = os.constants.priority.PRIORITY_BELOW_NORMAL;
const port = () => new Promise((resolve,reject) => {
  const s = net.createServer(); s.on('error',reject); s.listen(0,'127.0.0.1',() => {
    const p = s.address().port; s.close(() => resolve(p));
  });
});
os.setPriority(0,priority);
// Keep only OS essentials in the environment passed to the launcher.
for (const key of Object.keys(process.env)) {
  if (!/^(systemroot|windir|systemdrive|comspec|pathext|path|os|processor_architecture|number_of_processors|temp|tmp|programfiles(\(x86\))?|programw6432)$/i.test(key)) delete process.env[key];
}
const system = join(process.env.SystemRoot,'System32');
process.env.Path = [path.dirname(process.execPath),system,join(system,'WindowsPowerShell','v1.0')].join(';');
function seed(root,n) {
  const dataDir = join(root,'data'), cwd = join(root,'work'), home = join(root,'home'), ca = join(root,'ca');
  const project = join(ca,'projects',projectSlugOf(cwd));
  const env = {HOME:home, USERPROFILE:home, APPDATA:join(home,'AppData','Roaming'), LOCALAPPDATA:join(home,'AppData','Local'),
    CLAUDE_HUB_HOME_DIR:home, CLAUDE_HUB_E2E_FAKE_HOME:'1', AI_HUB_WORKSPACE_ROOT:cwd, AI_HUB_CODEAGENT_CONFIG_DIR:ca,
    AI_HUB_CODEAGENT_COMMAND:join(root,'codeagent.cmd'), HUB_SESSION_SEARCH_PREWARM:'0', CLAUDE_HUB_ASSISTANT_TIMER:'0',
    CLAUDE_HUB_FORUM_TIMER:'0', SERVE_FAKE_SESSION:'1', TEMP:root, TMP:root};
  for (const dir of [project,cwd,env.APPDATA,env.LOCALAPPDATA,join(dataDir,'arena-prompts'),join(dataDir,'meetings')]) fs.mkdirSync(dir,{recursive:true});
  const cli = join(root,'cli.js'), log = join(root,'starts');
  fs.writeFileSync(cli,[
    "const os = require('os'); os.setPriority(0,os.constants.priority.PRIORITY_BELOW_NORMAL);",
    "const type = process.argv[2]==='serve'?'serve':process.argv.includes('--resume')?'resume':'probe';",
    "process.env.SERVE_FAKE_SESSION='1'; process.env.SERVE_FAKE_STORE="+j(join(root,'fake-store.json'))+";",
    // Fixture understands only the four transport options. No tools are called.
    "if(type==='serve'){const a=process.argv.slice(3);process.argv.length=3;for(const k of ['--host','--port','--token','--config-dir'])if(a.includes(k))process.argv.push(k,a[a.indexOf(k)+1]);}",
    "require('fs').appendFileSync("+j(log)+", JSON.stringify({at:Date.now(),pid:process.pid,type})+'\\n');",
    "require(type==='serve'?"+j(join(__dirname,'fixtures','codeagent-serve-fake','codeagent-serve-fake.js'))+":"+j(join(__dirname,'fixtures','codeagent-pool-fake','codeagent-fake.js'))+");"
  ].join('\n'));
  fs.writeFileSync(env.AI_HUB_CODEAGENT_COMMAND,'@echo off\r\n"'+process.execPath+'" "'+cli+'" %*\r\n');
  const sessions=[], messages=[], turns=[], now=Date.now(), base=now-21*60000;
  const ids=Array.from({length:n},(_,i)=>'gc-agent-'+(i+1));
  const kind='codeagent', pty=mode.includes('pty');
  const meeting={schemaVersion:2,id:mid,title:'群聊性能复测',scene:'general',mode:'free',groupChat:true,groupMode:'fanout',
    workspace:cwd,workspaceLabel:'review',createdAt:base,updatedAt:now-1000,lastMessageTime:now-1000,subSessions:ids,
    slotSpecs:ids.map((_,i)=>({kind,memberId:'m'+(i+1)})),participants:ids.map((_,i)=>i),
    _cursors:Object.fromEntries(ids.map(id=>[id,0])),_nextIdx:0,_timeline:[]};
  for(const [i,hubId] of [...ids,other].entries()){
    const ccSessionId=randomUUID(), transcriptPath=join(project,ccSessionId+'.jsonl');
    sessions.push({schemaVersion:1,hubId,kind,title:i<n?'评审 '+(i+1):'普通会话',cwd,ccSessionId,transcriptPath,
      ...(i<n?{meetingId:mid,codeagentMemberCard:!pty}:{}),codeagentRunMode:pty?'pty':'serve',
      codeagentConfigDir:ca,lastMessageTime:now-2000,updatedAt:now-2000,savedAt:now});
  }
  const history=sessions.map(()=>[]);
  for(let t=1;t<=20;t++){
    const at=base+t*60000, q='第 '+t+' 轮，如何核对群聊切换后的历史记录和输入草稿？';
    const turn={n:t,userInput:q,by:{},byStatus:{},createdAt:at}; turns.push(turn);
    messages.push({id:'q'+t,role:'user',turnNum:t,seq:messages.length+1,content:q,createdAt:at});
    sessions.forEach(({hubId:sid,title,ccSessionId:sessionId},i)=>{
      if(i===n&&t>1)return;
      const content='**'+title+' · 第 '+t+' 轮**\n\n先记录当前显示的最后一条消息和输入框草稿，切到另一个会话再返回。\n\n- 检查消息顺序和成员状态。\n- 核对光标位置、草稿内容与发送按钮。\n- 若发生重复绘制，记录开始时间和持续时间，按轮次对照。';
      const meta={timestamp:new Date(at).toISOString(),cwd,sessionId}, u=randomUUID(), a=randomUUID();
      history[i].push({...meta,type:'user',uuid:u,message:{role:'user',content:q}},
        {...meta,type:'assistant',uuid:a,parentUuid:u,message:{role:'assistant',id:'msg_'+a,stop_reason:'end_turn',content:[{type:'text',text:content}]}});
      if(i===n)return;
      turn.by[sid]=content; turn.byStatus[sid]='completed';
      messages.push({id:'a'+t+'-'+i,seq:messages.length+1,turnNum:t,role:'assistant',sid,memberId:'m'+(i+1),speaker:title,
        content,status:'completed',answer:{state:'delivered',outcome:'ready',at:at+1000+i},createdAt:at+1000+i});
    });
  }
  sessions.forEach((s,i)=>fs.writeFileSync(s.transcriptPath,history[i].map(x=>j(x)).join('\n')+'\n'));
  fs.writeFileSync(join(root,'fake-store.json'),j(Object.fromEntries(sessions.map(s=>[s.ccSessionId,
    {id:s.ccSessionId,title:s.title,directory:cwd,model:{providerID:'w3',id:'GLM-5.2-WX-Auto'}}]))));
  fs.writeFileSync(join(dataDir,'state.json'),j({version:1,cleanShutdown:true,immersiveByMeeting:{},meetings:[meeting],sessions}));
  fs.writeFileSync(join(dataDir,'meetings',mid+'.json'),j(meeting));
  const memberIdsBySid=Object.fromEntries(ids.map((sid,i)=>[sid,'m'+(i+1)]));
  fs.writeFileSync(join(dataDir,'arena-prompts',mid+'-groupchat.json'),j({meetingId:mid,currentMode:'idle',currentTurn:20,nextMessageSeq:messages.length+1,messages,turns,memberIdsBySid}));
  return {dataDir,extraEnv:env,log};
}
async function until(c,expression,ms=16000){
  const end=Date.now()+ms;
  do {const v=await c.eval(expression); if(v)return v; await sleep(12);} while(Date.now()<end);
  throw Error('timeout '+expression.slice(0,110));
}
async function click(c,selector){
  const p=await until(c,`(()=>{for(const e of document.querySelectorAll(${j(selector)})){
    const r=e.getBoundingClientRect(),x=r.x+r.width*.45,y=r.y+r.height/2;
    if(r.width&&r.height&&e.contains(document.elementFromPoint(x,y)))return {x,y};
  }})()`);
  for(const type of ['mousePressed','mouseReleased'])await c.send('Input.dispatchMouseEvent',{type,...p,button:'left',clickCount:1});
}
function install(){
  if(!PerformanceObserver.supportedEntryTypes.includes('longtask'))throw Error('no longtask');
  const ipc=require('electron').ipcRenderer, invoke=ipc.invoke.bind(ipc);
  const tasks=[], collect=entries=>entries.forEach(e=>tasks.push([e.startTime,e.duration]));
  const observer=new PerformanceObserver(list=>collect(list.getEntries()));
  observer.observe({type:'longtask'});
  let b;
  ipc.invoke=function(channel,...args){
    if(!b)return invoke(channel,...args);
    const row={channel,at:performance.now()}; b.ipc.push(row);
    if(channel==='groupchat:get-state')row.caller=new Error().stack.split('\n').slice(2,9).map(x=>x.replace(/.*[\\/]/,'').replace(/\)$/,''));
    const p=invoke(channel,...args);
    p.then(v=>{row.end=performance.now(); if(channel==='cli-ready-status')row.ready=Array.isArray(v)?v:!!v;
      if(channel==='groupchat:get-state')row.messages=v?.messages?.length;
      if(channel==='resume-session')row.ok=!!v&&!v.error&&v.ok!==false;
    },()=>{row.end=performance.now();row.failed=true;});
    return p;
  };
  const status=()=>meetings['gc-perf'].subSessions.map(id=>{const s=sessions.get(id);return [s?.status,s?.codeagentRunMode];});
  document.addEventListener('pointerdown',e=>{
    if(!e.target.closest('[data-meeting-id="gc-perf"]'))return;
    window.__hubGcRenderTrace=[];
    b=window.__bench={start:performance.now(),ipc:[],before:status(),loaded:!!window.MeetingRoom,origin:performance.timeOrigin};
  },true);
  document.addEventListener('focusin',e=>{if(b&&e.target.id==='mr-input-box')b.focus??=performance.now();},true);
  document.addEventListener('input',e=>{if(b&&e.target.id==='mr-input-box'&&e.isTrusted&&e.target.textContent.includes('验'))b.typed??=performance.now();},true);
  window.__read=(quick=false)=>{
    collect(observer.takeRecords());
    const box=document.querySelector('#mr-input-box'), now=performance.now();
    const long=tasks.filter(([at,d])=>at+d>b.start);
    let stable=b.typed;
    for(const [at,d] of long)if(at<stable+500)stable=Math.max(stable,at+d);
    if(quick)return now>=stable+570 && !b.ipc.some(x=>x.channel==='resume-session'&&!x.end) && !!window.__hubGcRenderTrace.length;
    return {...b,long,stable,ms:stable-b.start,observed:now,after:status(),trace:window.__hubGcRenderTrace,
      typedOK:box.textContent.includes('验')&&box.isContentEditable&&!!box.getClientRects().length,
      cards:document.querySelectorAll('.mr-gc-messages [data-gc-msg-id]').length,
      latest:!!document.querySelector('[data-gc-msg-id="a20-0"]')};
  };
}
async function measure(c,pair,key,main){
  if(main)for(const client of [main,c]){await client.send('Profiler.enable');await client.send('Profiler.start');}
  await click(c,'[data-meeting-id="'+mid+'"]');
  await until(c,"window.__bench?.focus && activeMeetingId==='gc-perf' && document.activeElement.id==='mr-input-box'");
  await c.send('Input.insertText',{text:'验'});
  await until(c,'window.__bench.typed');
  await until(c,`performance.now()-window.__bench.start>=${key==='first'?3000:1400} && window.__read(true)`,30000);
  const r=pair[key]=await c.eval('window.__read()');
  if(main)for(const [name,client] of [['profile',c],['mainProfile',main]]){
    const {profile}=await client.send('Profiler.stop');
    for(const node of profile.nodes)node.callFrame.url=node.callFrame.url.split(/[\\/]/).pop();
    r[name]=profile;
  }
  console.log(pair.n,key,Math.round(r.ms),'input',Math.round(r.typed-r.start),'cards',r.cards,'paints',r.trace.length,'after',j([...new Set(r.after.map(x=>j(x)))]),'wakes',r.ipc.filter(x=>x.channel==='resume-session'&&x.ok).length);
  if(!r.typedOK||!r.latest||!r.ipc.some(x=>x.messages===20*(pair.n+1))||!Number.isFinite(r.ms))throw Error('invalid input/history');
  if(!mode.includes('pilot')&&r.after.some(x=>!x[0]||x[0]==='dormant'||x[1]!== (mode.includes('pty')?'pty':'serve')))throw Error('wake incomplete');
  await c.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
  await c.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Backspace',code:'Backspace',windowsVirtualKeyCode:8});
  await until(c,"!document.querySelector('#mr-input-box').textContent");
}
async function run(n,i){
  const root=fs.mkdtempSync(join(temp,'gcbench-'));
  process.env.TEMP=process.env.TMP=root;
  const {dataDir,extraEnv,log}=seed(root,n), pair={n,i,root};
  result.pairs.push(pair);
  let hub,c,main;
  try{
    const inspect=mode.includes('profile')?await port():0;
    hub=await launchIsolatedHub({dataDir,extraEnv,port:await port(),windowMode:WINDOW_MODE,label:'gc-open',
      extraArgs:['--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',
        ...(inspect?['--inspect=127.0.0.1:'+inspect]:[])]});
    os.setPriority(hub.pid,priority);pair.pid=hub.pid;pair.priority=os.getPriority(hub.pid);save();
    c=await connectFirstPage(hub,t=>t.type==='page'&&/renderer[\\/]index.html/.test(t.url),{waitMainMs:18000});
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,mobile:false,deviceScaleFactor:1});
    await until(c,`!!document.querySelector('[data-meeting-id="${mid}"]')`);
    if(inspect){
      if(!await require('./helpers/hub-launcher')._verifyCdpPortOwner(inspect,hub.pid))throw Error('inspector PID mismatch');
      const [target]=await (await fetch('http://127.0.0.1:'+inspect+'/json/list')).json();
      main=await require('./helpers/cdp-client').connectCDP(target.webSocketDebuggerUrl);
      if(await main.eval('process.pid')!==hub.pid)throw Error('inspector mismatch');
    }
    await sleep(1300);
    await c.eval('('+install.toString()+')()');
    await measure(c,pair,'first',main);
    await click(c,'.session-item[data-session-id="'+other+'"]');
    await until(c,"activeSessionId==='gc-elsewhere' && !activeMeetingId && !document.querySelector('#mr-input-box').getClientRects().length");
    await sleep(1300);
    await measure(c,pair,'back',main);
    if(PROBE){
      const pos=`(()=>{const box=document.querySelector('#mr-group-chat-panel .mr-gc-messages'),r=box.getBoundingClientRect();const q=[...box.querySelectorAll('[data-gc-msg-id]')].filter(e=>e.dataset.userQuestion==='true').pop();return {q:q&&q.dataset.gcMsgId,top:q?Math.round(q.getBoundingClientRect().top-r.top):null,h:Math.round(r.height)}})()`;
      const t0=Date.now();let p;
      do{p=await c.eval(pos);if(p.top!==null&&p.top>=0&&p.top<p.h/2)break;await sleep(100);}while(Date.now()-t0<5000);
      pair.landing={ok:p.top!==null&&p.top>=0&&p.top<p.h/2,afterMs:Date.now()-t0,...p};
      console.log('landing',n,j(pair.landing));
    }
    if(mode.includes('check')){
      const {checkReading,checkMembers}=require('./helpers/groupchat-open-checks');
      await checkReading(c,pair,{click,until,sleep});
      await checkMembers(c,pair,{until});
    }
  } catch(e) {
    if(c)pair.diag=await c.eval(`({a:typeof activeMeetingId==='undefined'?null:activeMeetingId,s:typeof activeSessionId==='undefined'?null:activeSessionId,active:document.activeElement.id,rows:[...document.querySelectorAll('[data-session-id]')].slice(0,18).map(e=>[e.dataset.sessionId,e.className]),r:window.__bench&&window.__read()})`).catch(()=>null);
    throw e;
  } finally {
    await main?.close();
    await c?.close();
    if(hub){
      const snap=hub.snapshot();
      pair.pids=[hub.pid,...(snap?.kids||[]).map(k=>k.pid)];
      pair.starts=fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split(/\r?\n/).map(x=>JSON.parse(x)):[];
      try {pair.exit=await gracefulQuit(hub,{timeoutMs:60000});}
      catch (e) { pair.teardownError=e.message; throw e; }
      finally {
        // Windows may retain signalled process handles, or recycle PIDs.
        // Match by live process and creation time, never by executable name.
        const wanted=new Map(pair.starts.map(s=>[s.pid,s.at]));
        for(const p of [snap?.root,...(snap?.kids||[])])if(p)wanted.set(p.pid,Date.parse(p.created));
        for(let k=0;k<4;k++){
          await sleep(500);
          const live=require('node:child_process').execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',
            'Get-Process -Id '+[...wanted.keys()].join(',')+' -ErrorAction SilentlyContinue | ForEach-Object { $born=$_.StartTime; if ($born -and !$_.HasExited) { "{0}|{1}" -f $_.Id,([DateTimeOffset]$born).ToUnixTimeMilliseconds() } }; exit 0'],
          {windowsHide:true,encoding:'utf8',timeout:20000});
          pair.left=live.trim().split(/\r?\n/).filter(Boolean).map(line=>line.split('|').map(Number))
            .filter(([id,ms])=>Math.abs(ms-wanted.get(id))<1500).map(([id])=>id);
          if(!pair.left.length)break;
        }
        pair.fallback=fs.existsSync(join(dataDir,'logs','card-fallback.log'));
        save();
        if(!snap?.root||pair.left.length)throw Error('check pid tree '+j(pair.left));
        if(pair.fallback&&!mode.includes('pilot'))throw Error('unexpected fallback');
      }
    }
    process.env.TEMP=process.env.TMP=temp;
  }
}
(async()=>{
  fs.mkdirSync(out,{recursive:true}); console.log(file,process.pid);save();
  const rounds=ROUNDS||(mode.includes('pilot')||mode.includes('profile')?1:5);
  // Resume an interrupted series at the next pair; retain the earlier JSON.
  let index = 0;
  for(let i=0;i<rounds;i++)for(const n of (TIERS?TIERS:mode.includes('pilot')?[4]:mode.includes('profile')?[12]:[[4,8,12],[8,12,4],[12,4,8]][i%3])){
    if(index++ < Number(process.argv[3] || 0))continue;
    if(Date.now()-stamp>1800000||fs.existsSync(file+'.stop'))throw Error('stop');
    await run(n,i);
  }
  result.complete=true;
})().catch(e=>{console.error(e.message);result.error=e.message.slice(0,180);process.exitCode=1;}).finally(save);
