'use strict';
// Real renderer, throwaway profile and no account material. Never submit a model request or claim a token.
const fs = require('node:fs'), path=require('node:path'), net=require('node:net'), os=require('node:os');
const assert=require('node:assert/strict');
const {launchIsolatedHub,gracefulQuit}=require('./helpers/hub-launcher');
const {connectFirstPage}=require('./helpers/cdp-client');
const repo=path.resolve(__dirname,'..');
const port=()=>new Promise((res,rej)=>{const srv=net.createServer();srv.on('error',rej);srv.listen(0,'127.0.0.1',()=>{const p=srv.address().port;srv.close(()=>res(p));});});
const sleep=ms=>new Promise(res=>setTimeout(res,ms));
async function run(){
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'coding-hub-'));
 const data=path.join(tmp,'data'), work=path.join(tmp,'work');
 for(const key of ['data','work','personal','scan'])fs.mkdirSync(path.join(tmp,key));
 fs.writeFileSync(path.join(work,'.aiwork-root'),'');
 const extraEnv={QINGZHOU_NO_OS_PROXY:'1',AI_HUB_WORKSPACE_ROOT:work,AI_HUB_CODEAGENT_CONFIG_DIR:path.join(tmp,'personal'),AI_HUB_CODEAGENT_POOL_SCAN_ROOT:path.join(tmp,'scan'),
  AI_HUB_CODEAGENT_COMMAND:path.join(repo,'tests/fixtures/help-ask-fake/codeagent.cmd'),CLAUDE_CONFIG_DIR:path.join(tmp,'claude'),CODEX_HOME:path.join(tmp,'codex'),
  HUB_SESSION_SEARCH_DISABLE_NATIVE:'1',CLAUDE_HUB_ASSISTANT_TIMER:'0',CLAUDE_HUB_FORUM_TIMER:'0',CLAUDE_HUB_ATTENDANCE_TIMER:'0'};
 let hub,c;
 const results=[];
 try {
  hub=await launchIsolatedHub({dataDir:data,port:await port(),windowMode:'hidden',label:'coding-launch-reads',extraEnv});
  c=await connectFirstPage(hub,null,{commandTimeoutMs:60000});
  const start=Date.now();
  while(!await c.eval("!!window.WorkspaceController?.loadSessionDefaults && !!window.LaunchCenter")) {
   if(Date.now()-start>30000)throw Error('launcher not ready');await sleep(160);
  }
  await sleep(1900);
  const probe=async(kind)=>{
   const ctrl=window.WorkspaceController, ipc=require('electron').ipcRenderer;
   const original=ipc.invoke;
   const counts={}, other={}, names=['company-api:get','codeagent-pool:list','workspace:list','workspace:root-disk','codeagent:models'];
   const exceptions=[];
   const onError=e=>{exceptions.push(e.reason?.message||'async failure');e.preventDefault();};
   window.addEventListener('unhandledrejection',onError);
   const t=performance.now();
   let last=t, active=0, ms=0;
   ipc.invoke=async function(name,...args){
    if(!names.includes(name))return original.call(this,name,...args);
    // 登录提示、首次上手卡也独立读取账号。单列这些后台读，避免计入本次启动。
    if(!String(new Error().stack).includes('workspace-controller.js')){
      other[name]=(other[name]||0)+1;
      return original.call(this,name,...args);
    }
    counts[name]=(counts[name]||0)+1;
    active++;
    try{return await original.call(this,name,...args);}
    finally{active--;last=performance.now();}
   };
   try {
    if(kind==='primary')await ctrl.loadSessionDefaults();
    else if(kind==='member')await ctrl.loadMemberLaunchState('deepseek-acp');
    else window.LaunchCenter.open('session',{kind});
    do {
     await new Promise(resolve=>setTimeout(resolve,50));
     if(performance.now()-t>25000)throw Error('IPC timeout '+kind);
    } while(active>0||performance.now()-last<480);
    ms=Math.round(last-t);
    const selected=['primary','member'].includes(kind)?null:ctrl.launchSnapshot().kind;
    // 新建和成员选择经过不同入口。只记录旧套餐标记是否存在，不保存账号等启动参数。
    const opts=kind==='deepseek-acp' ? ctrl.tuningOpts() :
      kind==='member' ? ctrl.buildSessionTuningOpts('deepseek-acp') : null;
    return {kind,selected,counts,other,ms,exceptions,...(opts ? {legacyRoute:!!opts.deepseekRoute} : {})};
   }finally{
    ipc.invoke=original;
    window.removeEventListener('unhandledrejection',onError);
    window.LaunchCenter.close();
   }
  };
  for(const kind of ['primary','claude','deepseek-acp','codex','codeagent','member','primary']){
   const result=await c.eval('('+probe.toString()+')('+JSON.stringify(kind)+')');
   console.log(JSON.stringify(result));
   results.push(result);
  }
  // 冷启动时套回非默认模型，模拟刷新比旧请求晚返回。只替换测试目录中的模型清单。
  const race = async () => {
    const ctrl=window.WorkspaceController, ipc=require('electron').ipcRenderer;
    const original=ipc.invoke, deferred=[], sleep=ms=>new Promise(r=>setTimeout(r,ms));
    const wait=async pred=>{for(let i=0;i<120;i++){if(pred())return;await sleep(50);} throw Error('restore wait '+deferred.length);};
    const models={options:[{id:'first',label:'First'},{id:'last-used',label:'Last used'}],defaultModel:'first'};
    try {
      window.LaunchCenter.open('session',{kind:'codeagent'});
      await sleep(700);
      ipc.invoke=function(name,...args){
        if(name==='codeagent:models') return new Promise(resolve=>deferred.push(resolve));
        return original.call(this,name,...args);
      };
      let done=false;
      const restore=ctrl.applyLaunchRecord({kind:'codeagent',model:'last-used',modelTouched:true},{keepWorkspace:true}).then(()=>{done=true;});
      await wait(()=>deferred.length===1);
      const refresh=ctrl.loadModelCatalog('codeagent');
      await wait(()=>deferred.length===2);
      deferred[0]({options:[]});
      await sleep(90);
      const premature=done;
      deferred[1](models);
      await Promise.all([restore,refresh]);
      const snapshot=ctrl.launchSnapshot();
      return {premature,model:snapshot.model,touched:snapshot.modelTouched};
    } finally {
      for(const finish of deferred)finish(models);
      ipc.invoke=original;
      window.LaunchCenter.close();
    }
  };
  const restored=await c.eval('('+race.toString()+')()');
  console.log(JSON.stringify({restored}));
  assert.deepEqual(restored,{premature:false,model:'last-used',touched:true});
  for(const r of results){
    assert.deepEqual(r.exceptions,[]);
    if(r.kind==='deepseek-acp'||r.kind==='member')assert.equal(r.legacyRoute,false,r.kind+' 不应提交隐藏的套餐来源');
    if(r.kind==='primary'||r.kind==='member'){
      assert.equal(r.counts['company-api:get'],1,r.kind);
      assert.equal(r.counts['codeagent-pool:list'],1,r.kind);
    }else{
      assert.equal(r.selected,r.kind,r.kind);
      assert.equal(r.counts['workspace:list'],1,r.kind);
      assert.equal(r.counts['workspace:root-disk'],1,r.kind);
      if(r.kind!=='codeagent')assert.equal(r.counts['company-api:get'],1,r.kind);
      else assert.equal(r.counts['codeagent:models'],1,r.kind);
      assert.equal(r.counts['codeagent-pool:list'],1,r.kind);
    }
  }
 }finally{
  if(c)c.close();
  if(hub)await gracefulQuit(hub);
  if(!hub||!hub.isAlive())fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3,retryDelay:250});
 }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
