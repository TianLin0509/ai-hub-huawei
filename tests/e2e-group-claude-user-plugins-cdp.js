'use strict';
// 真实界面：隔离 Hub 里建群聊，核对 Claude 成员实际收到的启动设置；重启 Hub 恢复后再核对一次。
// 假 Claude 记录启动参数，不联网、不含凭据。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),assert=require('node:assert/strict');
const {launchIsolatedHub,gracefulQuit}=require('./helpers/hub-launcher');
const {connectFirstPage}=require('./helpers/cdp-client');
const j=JSON.stringify,delay=ms=>new Promise(r=>setTimeout(r,ms));
const port=()=>new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
async function until(label,fn){const end=Date.now()+25000;while(!await fn()){if(Date.now()>end)throw Error('Timeout '+label);await delay(100);}}
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-group-plugins-e2e-'));
  const dataDir=path.join(root,'data'),workspace=path.join(root,'workspace'),capture=path.join(root,'capture'),claude=path.join(root,'claude');
  for(const dir of [dataDir,workspace,capture,claude])fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dataDir,'prepared-projects.json'),j({schemaVersion:1,projects:[],migrations:[]}));
  fs.writeFileSync(path.join(claude,'settings.json'),j({enabledPlugins:{'frontend-design@claude-plugins-official':true}}));
  const env={CLAUDE_HUB_E2E:'1',CLAUDE_CONFIG_DIR:claude,CODEX_HOME:path.join(root,'codex'),
    CLAUDE_HUB_CLAUDE_STREAM_FIXTURE:path.resolve(__dirname,'fixtures/claude-stream.js'),CLAUDE_HUB_FIXTURE_CONFIG_DIR:capture};
  const launches=()=>fs.readdirSync(capture).filter(f=>/^\d+\.json$/.test(f)).flatMap(f=>{try{return [JSON.parse(fs.readFileSync(path.join(capture,f),'utf8'))];}catch{return [];}});
  let hub,c;
  const launch=async()=>{hub=await launchIsolatedHub({dataDir,port:await port(),label:'group-plugins',windowMode:'hidden',extraEnv:env});c=await connectFirstPage(hub);await until('renderer',()=>c.eval('typeof sessions!=="undefined"&&document.readyState==="complete"'));};
  // 成员收到第一条消息才真正启动：点开群聊、输入、点发送，和用户一样。
  const ask=async(meetingId,text)=>{
    await until('侧栏里的群聊',()=>c.eval(`!!document.querySelector('[data-meeting-id="${meetingId}"]')`));
    await c.eval(`(()=>{const row=document.querySelector('[data-meeting-id="${meetingId}"]');(row.querySelector('.sl-title')||row).click();})()`);
    await until('群聊输入框',()=>c.eval(`(()=>{const e=document.querySelector('#mr-input-box');return !!e&&e.getBoundingClientRect().height>0;})()`));
    await c.eval(`document.querySelector('#mr-input-box').focus()`);
    await c.send('Input.insertText',{text});
    await until('文字已输入',()=>c.eval(`document.querySelector('#mr-input-box').innerText.includes(${j(text)})`));
    await c.eval(`document.querySelector('#mr-send-btn').click()`);
    await until('成员收到消息后启动',()=>launches().length>0);
  };
  const quit=async()=>{await c.close();c=null;const r=await gracefulQuit(hub);hub=null;assert.equal(r.forced,false);};
  const check=label=>{const all=launches();assert(all.length,label+'：没有抓到启动参数');
    for(const l of all)assert.equal(l.settings?.enabledPlugins,undefined,label+'：Hub 不应写插件开关');
    console.log('PASS '+label+'（'+all.length+' 次启动）');};
  const clear=()=>{for(const f of fs.readdirSync(capture))fs.rmSync(path.join(capture,f));};
  try{
    await launch();
    const meeting=await c.eval(`ipcRenderer.invoke('create-meeting',${j({scene:'general',groupChat:true,title:'插件设置验收',workspace,slots:[{kind:'claude',memberId:'m1',mcpProfile:'none'}]})})`);
    await ask(meeting.id,'第一条消息');
    check('新建群聊的 Claude 成员');
    await quit();clear();await launch();
    await ask(meeting.id,'重启后的消息');
    check('重启 Hub 后恢复的 Claude 成员');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(claude,'settings.json'),'utf8')).enabledPlugins,{'frontend-design@claude-plugins-official':true},'用户自己的插件设置原样保留');
    await quit();
  }catch(error){
    if(c)console.error('现场：',await c.eval(`JSON.stringify({ready:document.readyState,text:document.body.innerText.slice(0,300),s:typeof sessions==='undefined'?null:[...sessions.values()].map(x=>({kind:x.kind,status:x.status,rt:x.nativeRuntime&&{c:x.nativeRuntime.connection,s:x.nativeRuntime.state,r:x.nativeRuntime.reason,l:x.nativeRuntime.lazyStart},e:x.nativeActionError}))})`).catch(e=>e.message));
    throw error;
  }finally{
    if(c)await c.close().catch(()=>{});
    if(hub)await gracefulQuit(hub).catch(()=>{});
    fs.rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:300});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
