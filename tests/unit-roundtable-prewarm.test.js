'use strict';
const { test, beforeEach } = require('node:test');
const {sharedBudget} = require('../core/click-budget');
beforeEach(()=>{ sharedBudget.clicks.length=0; });
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createWebSessions } = require('../main/web-sessions');
const { createWebRoundtable, SUPPORTED } = require('../main/web-page-agent');
const tick = () => new Promise(r => setImmediate(r));
const delay = ms => new Promise(r => setTimeout(r,ms));
function fixture(t, load, options={}, onRoundtableChanged) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'roundtable-prewarm-'));
  if (!options.defaults) fs.writeFileSync(path.join(dataDir,'web-sessions.json'),JSON.stringify({settings:{autoPassGate:true}}));
  if (options.saved) fs.writeFileSync(path.join(dataDir,'web-sessions.json'),JSON.stringify(options.saved));
  const views=[], loads=[], logs=[];
  class View {
    constructor() {
      views.push(this);
      const wc = this.webContents = Object.assign(new EventEmitter(),{
        isDestroyed:()=>!!wc.closed, focus(){}, close:()=>{wc.closed=true;}, isLoading:()=>!!wc.loading,
        getURL:()=>wc.url, setWindowOpenHandler:fn=>{wc.popup=fn;},
        loadURL:async url=>{
          loads.push(url); wc.url=url;wc.loading=true;wc.emit('did-start-loading');
          await load?.(wc,url);
          wc.loading=false;wc.emit('did-stop-loading');
        },
        executeJavaScriptInIsolatedWorld:async (_,[{code}])=>code.includes('probeComposer') ?
          {ready:true,unused:!wc.used} : true,
      });
    }
    setBackgroundColor(){} setVisible(v){this.visible=v;} setBounds(b){this.bounds=b;}
    getBounds(){return this.bounds;} getVisible(){return this.visible;}
  }
  const win={isDestroyed:()=>false,contentView:{children:views,removeChildView(){}}};
  const logger={warn(...args){logs.push(JSON.stringify(args));},log(...args){logs.push(JSON.stringify(args));}};
  const web=createWebSessions({dataDir,logger,gateBudget:sharedBudget,getWindow:()=>win,WebContentsView:View,
    session:{fromPartition:()=>({getUserAgent:()=>'',setPermissionCheckHandler(){},setPermissionRequestHandler(){}})},...options});
  const rt=createWebRoundtable({dataDir,web,logger,onChanged:onRoundtableChanged});
  let closed=false;
  function close(){if(!closed){rt.dispose();web.dispose();closed=true;}}
  t.after(()=>{close();fs.rmSync(dataDir,{recursive:true,force:true});});
  return {web,rt,views,loads,logs,dataDir,close};
}
test('原网页布局只接受本桌成员，遮挡、右分屏和独立网页各自收放，切界面不重新加载', async t=>{
  const {rt, web, views, loads}=fixture(t);
  const {tables:[table]}=rt.create({sites:['deepseek','chatgpt','gemini']});
  await tick();
  const [a,b,c]=table.members;
  const cell=id=>({id,bounds:{x:50,y:60,width:280,height:350},zoom:0.8});
  const layout=(ids,opts={})=>web.setLayout({tableId:table.id,cells:ids.map(cell),...opts});
  for (const v of views) {
    v.webContents.getZoomFactor=()=>v.zoom??1.1;
    v.webContents.setZoomFactor=z=>{v.zoom=z;};
  }
  assert.deepEqual(layout([a,b,c],{tableId:'other'}).shownIds,[]);
  const other=web.create({site:'kimi'});
  assert.deepEqual(layout([a,a,other.id]).shownIds,[a]);
  assert.deepEqual(layout([a,b,c]).shownIds,[a,b,c]);
  assert.ok(views.every(v=>v.visible && v.zoom===0.8));
  layout([a,b,c],{covered:true});
  assert.ok(views.every(v=>!v.visible));
  layout([a]); layout([b],{slot:'secondary'});
  layout([]);
  assert.deepEqual(web.list().cells.filter(x=>x.shown).map(x=>x.id),[b]);
  web.show({id:a,bounds:cell(a).bounds});
  layout([],{slot:'secondary'});
  assert.equal(web.list().shownId,a);
  assert.ok(views.every(v=>v.zoom===1.1));
  assert.equal(loads.length,3);
});
test('网页布局和临时截图只接收主窗口的请求', async ()=>{
  const handlers={};
  const {registerWebSessionsIpc}=require('../main/web-sessions');
  const win={isDestroyed:()=>false,webContents:{}};
  registerWebSessionsIpc({handle:(k,f)=>{handlers[k]=f;}},{getWindow:()=>win,
    web:{setLayout:()=>({ok:true}),snapshot:()=>({ok:true})}});
  for (const name of ['web-sessions:layout','web-sessions:snapshot']) {
    assert.equal((await handlers[name]({sender:{}})).ok,false);
    assert.equal((await handlers[name]({sender:win.webContents})).ok,true);
  }
});
test('creation warms at most three, remove cancels waiting and active pages', async t=>{
  const {rt,views}=fixture(t,()=>delay(100));
  const r=rt.create({sites:SUPPORTED});
  assert.ok(r.tables[0].memberInfo.every(m=>m.warm==='queued'));
  await tick();
  assert.equal(views.length,3);
  assert.ok(views.every(v=>v.visible===false));
  assert.equal(views[0].webContents.popup({url:'https://example.test/'}).action,'deny');
  rt.remove({tableId:r.tableId});
  await delay(330);
  assert.equal(views.length,3);
  assert.ok(views.every(v=>v.webContents.closed));
});
test('fresh reuses the same pending navigation, rejects used pages and non-home URLs', async t=>{
  const {rt,web,views,loads}=fixture(t,()=>delay(40));
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  const {wc}=await web.pageFor(a.members[0],{fresh:true});
  assert.equal(loads.length,2);
  assert.equal(rt.state().tables[0].memberInfo[0].warm,'ready');
  wc.used=true;
  await web.pageFor(a.members[0],{fresh:true});
  assert.equal(loads.length,3);
  wc.used=false;wc.url+='chat/previous';
  await web.pageFor(a.members[0],{fresh:true});
  assert.equal(loads.length,4);
  rt.update({tableId:a.id,sites:['deepseek','qwen']});
  await tick();
  assert.equal(views.length,3);
  assert.equal(views[1].webContents.closed,true);
});
test('failed warmup does not strand the first question',async t=>{
  let failed=false;
  const {rt,web,loads}=fixture(t,wc=>{if(!failed){failed=true;wc.loading=false;throw Error('network');}});
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await delay(330);
  assert.equal(rt.state().tables[0].memberInfo[0].warm,'error');
  await web.pageFor(a.members[0],{fresh:true});
  assert.equal(loads.length,3);
});

test('roundtable gate excludes ordinary pages until they join the table',async t=>{
  const portal='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
  let clicks=0;
  const prepared=[],debuggers=[];
  const {rt,web,views,loads}=fixture(t,(wc,url)=>{
    wc.url=portal;
    let attached=false;
    const mouse=[],emulated=[];
    debuggers.push(()=>attached);
    wc.debugger={
      attach(){attached=true;},detach(){attached=false;},isAttached:()=>attached,
      async sendCommand(method,params) {
        if (method==='Runtime.evaluate') {
          return {result:{value:params.expression.includes(',"arm",') ? {x:304,y:220} : params.expression.includes(',"hover",') ? 'hover' : 'ready'}};
        }
        assert.equal(attached,true);
        if (method.startsWith('Emulation.')) { assert.equal(mouse.length,0,'prepared before the mouse'); emulated.push(method.slice(10)); return; }
        assert.equal(method,'Input.dispatchMouseEvent');
        assert.deepEqual([params.x,params.y],[304,220]);
        mouse.push(params.type);
        if (params.type!=='mouseReleased') return;
        assert.deepEqual(mouse,['mouseMoved','mousePressed','mouseReleased']);
        clicks++; prepared.push(emulated.join());
        wc.url=url;wc.emit('did-navigate',{},url);wc.emit('did-stop-loading');
      },
    };
    wc.emit('did-navigate',{},portal);
  });
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await delay(420);
  assert.equal(clicks,2);
  // 没显示过的网页视口是 0×0：点之前给尺寸和焦点，点完断开，两项一起失效。
  assert.deepEqual(prepared,Array(2).fill('setDeviceMetricsOverride,setFocusEmulationEnabled'));
  assert.deepEqual(debuggers.map(on=>on()),[false,false]);
  const page=await web.pageFor(a.members[0],{fresh:true},{cancelled:()=>false,onWait(){}});
  assert.equal(page.restoredUrl,'https://chat.deepseek.com/');
  assert.equal(loads.length,2);
  const direct=web.create({site:'kimi'});
  views.forEach(v=>{v.webContents.focus=()=>{};});
  web.show({id:direct.id});
  await delay(300);
  assert.equal(clicks,2,'ordinary pages are outside this consent');
  rt.update({tableId:a.id,members:[...a.members,direct.id]});
  await delay(350);
  assert.equal(clicks,3,'an existing page can join the table');
  assert.equal(prepared[2],'','a page the user is looking at is never resized');
  rt.update({tableId:a.id,members:a.members});
  visit(views[2].webContents,portal);
  await tick();
  assert.equal(clicks,3,'leaving the last table revokes automatic clicks');
});

test('manual gate return resumes one pending send, no duplicate after retry', async t=>{
  let sends=0, auto=0;
  const {rt,web,views,loads}=fixture(t,(wc,url)=>{
    wc.url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    wc.executeJavaScript=async ()=>{auto++;return 'reject';};
    wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>{
      if(code.startsWith('typeof'))return true;
      if(code.includes('YZ_SEND'))sends++;
      return {ok:true,baseline:{},url,fresh:true,ready:true,unused:true};
    };
    wc.emit('did-navigate',{},wc.url);
  });
  rt.setGatePreference({autoPassGate:false});
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  rt.ask({tableId:a.id,text:'你是什么模型？',fresh:true});
  await delay(360);
  const jobs=()=>rt.list().tables[0].rounds[0].jobs;
  assert.equal(auto,0);
  assert.ok(jobs().every(j=>j.gateBlocked && !j.gateConsent && !j.waitingForSite));
  const args={tableId:a.id,jobId:jobs()[0].id};
  assert.throws(()=>rt.retryGate(args),/已关闭/);
  rt.setGatePreference({autoPassGate:true});
  await tick();
  const retry=rt.retryGate(args).tables[0].rounds[0].jobs[0];
  assert.ok(retry.waitingForSite && !retry.gateBlocked);
  await tick();
  assert.equal(auto,3);
  assert.equal(jobs()[0].gateBlocked,true);
  const wc=views[0].webContents;
  wc.url=loads[0];wc.emit('did-navigate',{},wc.url);wc.emit('did-stop-loading');
  await delay(1540);
  assert.equal(sends,1);
  assert.equal(jobs()[0].gateBlocked,false);
  assert.equal(jobs()[0].status,'unconfirmed');
  assert.throws(()=>rt.retryGate(args),/已停止/);
  assert.equal(loads.length,2);
  assert.equal(web.state().autoPassGate,true);
});

test('without the click budget module nothing is clicked, no setting is offered, and manual passing still works',async t=>{
  // 公开版不带 core/net-unblock：主进程不传额度。旧代码顶层引用它，整个「AI 网页」在公开版里加载就报错。
  for(const f of ['core/web-roundtable/site-gate.js','main/web-sessions.js'])
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'..',f),'utf8'),/net-unblock/);
  let clicks=0;
  const gate='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
  const {rt,web,views}=fixture(t,wc=>{wc.url=gate;wc.debugger={isAttached:()=>true,sendCommand:async()=>{clicks++;return {result:{value:'ready'}};}};},{gateBudget:null});
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await delay(700);
  const state=rt.state();
  assert.equal(state.autoPassGate,undefined);
  assert.deepEqual(state.tables[0].memberInfo.map(m=>[m.warm,m.gateTries]),[['blocked',0],['blocked',0]]);
  assert.equal(clicks,0);
  assert.throws(()=>web.setGatePreference({autoPassGate:true}),/没有自动放行/);
  assert.throws(()=>web.retryGate(a.members[0]),/没有自动放行/);
  // 用户自己在网页里放行后，照样认回来
  views[0].webContents.url='https://chat.deepseek.com/';views[0].webContents.emit('did-stop-loading');
  await delay(300);
  assert.equal(rt.state().tables[0].memberInfo[0].warm,'ready');
});
test('upgrading a profile that never chose still asks first and never clicks on its own',async t=>{
  // 老用户升级：旧版写下的设置里没有这一项（或写着 null），都算没问过，不能因为升级变成默认开。
  for(const settings of [{dockEnabled:false},{dockEnabled:false,autoPassGate:null},{autoPassGate:'true'}]){
    let clicks=0;
    const gate='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    const {rt,close}=fixture(t,wc=>{wc.url=gate;wc.debugger={isAttached:()=>true,sendCommand:async()=>{clicks++;return {result:{value:'ready'}};}};},{defaults:true,saved:{version:1,settings,items:[]}});
    rt.create({sites:['deepseek','gemini']});
    await delay(500);
    const state=rt.state();
    assert.equal(state.autoPassGate,null);
    assert.deepEqual(state.tables[0].memberInfo.map(m=>[m.warm,m.gateTries]),[['blocked',0],['blocked',0]]);
    assert.equal(clicks,0);
    close();
  }
});
test('half-hour quota used up: the manual way out shows at once instead of waiting',async t=>{
  for(let i=0;i<15;i++)sharedBudget.take();
  t.after(()=>{sharedBudget.clicks=[];});
  let auto=0;
  const {rt}=fixture(t,wc=>{
    wc.url=gateUrl;wc.executeJavaScript=async ()=>{auto++;return 'reject';};
    wc.emit('did-navigate',{},wc.url);
  });
  rt.create({sites:['chatgpt','gemini']});
  await delay(100);
  assert.deepEqual(rt.list().tables[0].memberInfo.map(m=>m.warm),['blocked','blocked']);
  assert.equal(auto,0);
});
test('a gate that names no target is left to the user once the page was heading elsewhere',async t=>{
  let auto=0;
  const {rt,web,views}=fixture(t,wc=>{wc.executeJavaScript=async ()=>{auto++;return 'reject';};});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  await delay(100);
  const go=(wc,url)=>{wc.emit('did-start-navigation',{},url,false,true);visit(wc,gateUrl);};
  go(views[0].webContents,'https://example.test/');
  go(views[1].webContents,'https://gemini.google.com/app');
  await delay(50);
  assert.equal(web.warmInfo(a.members[0]).warm,'blocked');
  assert.equal(auto,1,'only the page still heading to its own site is tried');
  assert.throws(()=>web.retryGate(a.members[0]),/无法确认/);
});
test('a gate that appears after sending offers the manual way out, then reads on without resending',async t=>{
  let sends=0;
  const {rt,views}=fixture(t,wc=>{
    wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>{
      if(code.startsWith('typeof'))return true;
      if(code.includes('YZ_SEND'))sends++;
      return {ok:true,baseline:{},url:wc.url,fresh:true,ready:true,unused:true};
    };
  });
  rt.setGatePreference({autoPassGate:false});
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await delay(100);
  rt.ask({tableId:a.id,text:'问题',fresh:true});
  const job=()=>rt.list().tables[0].rounds[0].jobs[0];
  for(let i=0;i<40&&sends<2;i++)await delay(100);
  assert.equal(sends,2);
  const wc=views[0].webContents, back=wc.url;
  visit(wc,gateUrl);
  for(let i=0;i<40&&!job().gateBlocked;i++)await delay(100);
  assert.deepEqual([job().gateBlocked,job().gateReading,job().gateConsent],[true,true,false]);
  visit(wc,back);
  for(let i=0;i<40&&job().gateBlocked;i++)await delay(100);
  assert.equal(job().gateBlocked,false);
  assert.equal(sends,2);
});
test('consent asked after sending is accepted, passes the gate and reads on without resending',async t=>{
  let sends=0, auto=0;
  const {rt,views}=fixture(t,wc=>{
    wc.executeJavaScript=async ()=>{auto++;return 'reject';};
    wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>{
      if(code.startsWith('typeof'))return true;
      if(code.includes('YZ_SEND'))sends++;
      return {ok:true,baseline:{},url:wc.url,fresh:true,ready:true,unused:true};
    };
  },{defaults:true});
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await delay(100);
  rt.ask({tableId:a.id,text:'问题',fresh:true});
  const job=()=>rt.list().tables[0].rounds[0].jobs[0];
  for(let i=0;i<40&&sends<2;i++)await delay(100);
  visit(views[0].webContents,gateUrl);
  for(let i=0;i<40&&!job().gateBlocked;i++)await delay(100);
  assert.deepEqual([job().gateConsent,job().gateReading,auto],[true,true,0]);
  rt.setGatePreference({tableId:a.id,jobId:job().id,autoPassGate:true});
  await delay(50);
  assert.equal(rt.list().autoPassGate,true);
  assert.equal(auto,1);
  assert.equal(sends,2);
});
test('a docked page that hits an unnamed gate while being read is left to the user',async t=>{
  let auto=0;
  const {rt,web}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async()=>({browserKey:'test',browserName:'Offline'}),close(){},dispose(){},placeOffscreen(){},hide(){},
    cdpPageFor:async(_id,{siteUrl})=>({getURL:()=>siteUrl,isDestroyed:()=>false,isLoading:()=>false,release(){},
      executeJavaScriptInIsolatedWorld:async()=>({ready:true,unused:true})}),
  })});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  await delay(400);
  const read=url=>web.observeReadPage(a.members[0],{getURL:()=>url,isDestroyed:()=>false,isLoading:()=>false,evaluateGate:async()=>{auto++;return 'reject';}});
  read(gateUrl);await delay(20);
  assert.equal(auto,0);
  assert.equal(web.warmInfo(a.members[0]).warm,'blocked');
  read(gptHome);
  read(gateUrl+'?ori_url='+encodeURIComponent(Buffer.from(gptHome).toString('base64')));await delay(20);
  assert.equal(auto,1,'a gate that names its own site is still passed');
});
test('a page whose debugger is already in use keeps it and gets its own size and focus back',async t=>{
  const sent=[];let failed=false,detached=0;
  const {rt}=fixture(t,(wc,url)=>{
    wc.url=gateUrl;
    wc.debugger={attach(){},detach(){detached++;},isAttached:()=>true,async sendCommand(method,params){
      if(method==='Runtime.evaluate')return {result:{value:params.expression.includes(',"arm",')?{x:1,y:2}:params.expression.includes(',"hover",')?'hover':'ready'}};
      if(url.includes('chatgpt')&&!/UserAgent|Page\./.test(method))sent.push(method.split('.')[1]+(params?.enabled===false?':off':''));
      if(method==='Emulation.clearDeviceMetricsOverride'&&!failed){failed=true;throw Error('busy');}
      if(params?.type==='mouseReleased'){wc.url=url;wc.emit('did-navigate',{},url);wc.emit('did-stop-loading');}
    }};
    wc.emit('did-navigate',{},gateUrl);
  });
  rt.create({sites:['chatgpt','gemini']});
  await delay(600);
  assert.deepEqual(sent,['setDeviceMetricsOverride','setFocusEmulationEnabled','dispatchMouseEvent','dispatchMouseEvent','dispatchMouseEvent',
    'clearDeviceMetricsOverride','clearDeviceMetricsOverride','setFocusEmulationEnabled:off']);
  assert.equal(detached,0);
});
test('closing a table while the gate listener loads prevents a delayed click',async t=>{
  let ready, clicks=0;
  const pending=new Promise(resolve=>{ready=resolve;});
  const {rt}=fixture(t,wc=>{
    wc.url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    wc.executeJavaScript=async code=>{
      if(code.includes(',"arm",')){clicks++;return {x:1,y:2};}
      return pending;
    };
    wc.emit('did-navigate',{},wc.url);
  });
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await tick();
  assert.equal(rt.list().tables[0].memberInfo[0].warm,'gate');
  rt.remove({tableId:a.id,closeMembers:false});
  ready('ready');
  await tick();
  assert.equal(clicks,0);
});

test('a page that cannot be probed for a moment is probed again, not reported as failed',async t=>{
  // 12-22 绿区真机：窗口刚开、网页还在跳转时探测落空一次，旧代码当场判「没打开」，也不留原因。
  let probes=0;
  const {rt}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async()=>({browserName:'Offline',browserKey:'test'}),close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async(_id,{siteUrl})=>{
      let first=true;
      return {getURL:()=>siteUrl,isDestroyed:()=>false,isLoading:()=>false,release(){},
        executeJavaScriptInIsolatedWorld:async(_,[{code}])=>{
          if(!code.includes('probeComposer'))return true;
          probes++;
          if(first){first=false;throw Error('Cannot find context with specified id');}
          return {ready:true,unused:true};
        }};
    },
  })});
  rt.create({sites:['chatgpt','gemini']});
  await delay(900);
  assert.deepEqual(rt.state().tables[0].memberInfo.map(m=>m.warm),['ready','ready']);
  assert.equal(probes,4);
});
test('a page that never answers the probe holds the first question for about four seconds, not longer',async t=>{
  const {rt}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async()=>({browserName:'Offline',browserKey:'test'}),close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async(_id,{siteUrl})=>({getURL:()=>siteUrl,isDestroyed:()=>false,isLoading:()=>false,release(){},
      executeJavaScriptInIsolatedWorld:()=>new Promise(()=>{})}),
  })});
  rt.create({sites:['chatgpt','gemini']});
  await delay(5200);
  assert.deepEqual(rt.state().tables[0].memberInfo.map(m=>m.warm),['error','error']);
});
test('a page that freezes right before the deadline does not add its own timeout to the first question',async t=>{
  const {rt}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async()=>({browserName:'Offline',browserKey:'test'}),close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async(_id,{siteUrl})=>{
      const from=Date.now();
      return {getURL:()=>siteUrl,isDestroyed:()=>false,isLoading:()=>false,release(){},
        executeJavaScriptInIsolatedWorld:async(_,[{code}])=>!code.includes('probeComposer') ? true :
          Date.now()-from<8300 ? {ready:false} : new Promise(()=>{})};
    },
  })});
  rt.create({sites:['chatgpt','gemini']});
  await delay(8000);
  assert.deepEqual(rt.state().tables[0].memberInfo.map(m=>m.warm),['loading','loading']);
  await delay(1700);
  assert.deepEqual(rt.state().tables[0].memberInfo.map(m=>m.warm),['error','error']);
});
test('a page that redirects late and misses one probe still becomes ready',async t=>{
  let probes=0;
  const {rt}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async()=>({browserName:'Offline',browserKey:'test'}),close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async(_id,{siteUrl})=>{
      const from=Date.now();let missed=false;
      return {getURL:()=>siteUrl,isDestroyed:()=>false,isLoading:()=>false,release(){},
        executeJavaScriptInIsolatedWorld:async(_,[{code}])=>{
          if(!code.includes('probeComposer'))return true;
          probes++;
          if(Date.now()-from<4500)return {ready:false};
          if(!missed){missed=true;throw Error('Cannot find context with specified id');}
          return {ready:true,unused:true};
        }};
    },
  })});
  rt.create({sites:['chatgpt','gemini']});
  await delay(6200);
  assert.ok(probes>4);
  assert.deepEqual(rt.state().tables[0].memberInfo.map(m=>m.warm),['ready','ready']);
});
test('dock first question takes the background lease and resumes without navigating',async t=>{
  let opened=0, leases=0, clicks=0, releases=0;
  const {rt,web}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async (_id,opts)=>{
      assert.ok(opts.background && opts.enableCdp);
      opened++;
      return {browserName:'Offline',browserKey:'test'};
    },
    close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async (_id,{siteUrl})=>{
      leases++;
      let url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
      return {
        getURL:()=>url,isDestroyed:()=>false,isLoading:()=>false,
        evaluateGate:async code=>code.includes(',"arm",') ? {x:240,y:180} : code.includes(',"hover",') ? 'hover' : 'ready',
        sendGateMouse:async params=>{
          assert.deepEqual([params.x,params.y],[240,180]);
          if(params.type==='mouseReleased'){clicks++;url=siteUrl;}
        },
        executeJavaScriptInIsolatedWorld:async()=>({ready:true,unused:true}),
        release:()=>{releases++;},
      };
    },
  })});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  await delay(400);
  for(const member of a.members){
    const page=await web.pageFor(member,{fresh:true},{cancelled:()=>false,onWait(){}});
    assert.ok(page.restoredUrl);
    page.wc.release();
  }
  assert.deepEqual([opened,leases,clicks,releases],[2,2,2,2]);
});

test('first use always waits for consent, then all waiting jobs try immediately',async t=>{
  let auto=0;
  const {rt}=fixture(t,wc=>{
    wc.url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    wc.executeJavaScript=async ()=>{auto++;return 'reject';};
    wc.emit('did-navigate',{},wc.url);
  },{defaults:true,memberEdition:true}); // Even a legacy caller cannot grant consent.
  const r=rt.create({sites:['deepseek','gemini']});
  assert.equal(r.autoPassGate,null);
  rt.ask({tableId:r.tableId,text:'你是什么模型？',fresh:true});
  await delay(360);
  const jobs=rt.list().tables[0].rounds[0].jobs;
  assert.ok(jobs.every(j=>j.gateBlocked && j.gateConsent));
  assert.equal(auto,0);
  const state=rt.setGatePreference({autoPassGate:true,tableId:r.tableId,jobId:jobs[0].id});
  assert.equal(state.autoPassGate,true);
  assert.ok(state.tables[0].rounds[0].jobs.every(j=>j.waitingForSite && !j.gateBlocked && !j.gateConsent));
  await tick();
  assert.equal(auto,2);
});

test('a dock with no endpoint reports manual intervention without a browser restart',async t=>{
  let opened=0,leases=0;
  const {rt}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},createDock:()=>({
    open:async ()=>{opened++;return {title:'HIS Proxy Notification',browserName:'Offline',browserKey:'test'};},
    close(){},dispose(){},placeOffscreen(){},state:()=>({debugPort:0}),
    cdpPageFor:async ()=>{leases++;throw Error('no endpoint');},
  })});
  const {tableId}=rt.create({sites:['chatgpt','gemini']});
  rt.ask({tableId,text:'你是什么模型？',fresh:true});
  await delay(360);
  const {memberInfo,rounds}=rt.list().tables[0];
  assert.ok(memberInfo.every(m=>m.warm==='blocked'));
  assert.ok(rounds[0].jobs.every(j=>j.gateBlocked && j.gateManualOnly && !j.gateConsent));
  assert.equal(leases,0);
  assert.equal(opened,2);
});

test('asking during hydration waits for the editor instead of reloading',async t=>{
  const {rt,web,loads}=fixture(t,wc=>{
    let samples=0;
    wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>code.startsWith('typeof') ? true :
      {ready:++samples>=3,unused:true};
  });
  const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
  await web.pageFor(a.members[0],{fresh:true});
  assert.equal(loads.length,2);
});
test('removing a borrowed member cancels its unsent question, preserving the open page',async t=>{
  const {rt,web,views}=fixture(t,wc=>{
    wc.url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    wc.executeJavaScript=async ()=>'reject';
    wc.emit('did-navigate',{},wc.url);
  });
  const members=['deepseek','gemini','kimi'].map(site=>web.create({site}).id);
  const {tableId}=rt.create({members});
  rt.ask({tableId,text:'你是什么模型？'});
  await delay(360);
  const updated=rt.update({tableId,members:members.slice(1)});
  const old=updated.tables[0].rounds[0].jobs.find(j=>j.member===members[0]);
  assert.equal(old.status,'stopped');
  assert.ok(!views[0].webContents.closed);
});

test('a new profile asks once and both explicit choices survive a restart',t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'roundtable-gate-choice-'));
  const open=()=>{
    const web=createWebSessions({dataDir,gateBudget:sharedBudget,getWindow:()=>null});
    const rt=createWebRoundtable({web,dataDir});
    return {rt,close(){rt.dispose();web.dispose();}};
  };
  let current=open();
  t.after(()=>{current.close();fs.rmSync(dataDir,{recursive:true,force:true});});
  assert.equal(current.rt.list().autoPassGate,null);
  for (const autoPassGate of [true,false]) {
    assert.equal(current.rt.setGatePreference({autoPassGate}).autoPassGate,autoPassGate);
    current.close();
    current=open();
    assert.equal(current.rt.list().autoPassGate,autoPassGate);
  }
});

function failPreferenceSave(t,dataDir) {
  const target=path.join(dataDir,'web-sessions.json');
  const rename=fs.renameSync;
  const mock=t.mock.method(fs,'renameSync',(src,dst)=>{
    if(dst===target) throw Object.assign(new Error('fixture disk full'),{code:'ENOSPC'});
    return rename(src,dst);
  });
  return ()=>mock.mock.restore();
}

test('failed gate save stops pending clicks immediately and a second disable survives restart',async t=>{
  const pending=Promise.withResolvers();
  let probes=0, clicks=0;
  const webChanges=[],roundtableChanges=[];
  const {rt,web,dataDir,logs,close}=fixture(t,wc=>{
    wc.url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
    wc.executeJavaScript=async code=>{
      if (code.includes(',"arm",')) { clicks++;return {x:200,y:180}; }
      probes++;
      return pending.promise;
    };
    wc.emit('did-navigate',{},wc.url);
  },{onChanged:s=>webChanges.push(s.autoPassGate)},s=>roundtableChanges.push(s.autoPassGate));
  const fromDisk=()=>JSON.parse(fs.readFileSync(path.join(dataDir,'web-sessions.json'),'utf8')).settings.autoPassGate;
  rt.create({sites:['deepseek','gemini']});
  await tick();
  assert.equal(probes,2);
  assert.equal(fromDisk(),true);
  const restore=failPreferenceSave(t,dataDir);
  assert.throws(()=>rt.setGatePreference({autoPassGate:false}),{
    message:'已停止自动放行，但没能保存，重启后可能恢复，请再点一次',
  });
  assert.equal(rt.list().autoPassGate,false);
  assert.equal(web.state().autoPassGate,false);
  assert.equal(fromDisk(),true);
  assert.ok(logs.some(s=>s.includes('fixture disk full')));
  pending.resolve('ready');
  await delay(120);
  assert.equal(clicks,0);
  assert.equal(webChanges.at(-1),false);
  assert.equal(roundtableChanges.at(-1),false);
  restore();
  assert.equal(rt.setGatePreference({autoPassGate:false}).autoPassGate,false);
  assert.equal(fromDisk(),false);
  close();
  const reopened=createWebSessions({dataDir,gateBudget:sharedBudget,getWindow:()=>null});
  try {assert.equal(reopened.state().autoPassGate,false);}
  finally {reopened.dispose();}
});

test('failed gate save while enabling reports a session-only choice on both state channels',async t=>{
  const webChanges=[],roundtableChanges=[];
  const {rt,dataDir}=fixture(t,null,{defaults:true,onChanged:s=>webChanges.push(s.autoPassGate)},
    s=>roundtableChanges.push(s.autoPassGate));
  rt.setGatePreference({autoPassGate:false});
  await delay(120);
  const restore=failPreferenceSave(t,dataDir);
  assert.throws(()=>rt.setGatePreference({autoPassGate:true}),{
    message:'这次已开启，但没能保存，重启后要重新打开',
  });
  assert.equal(rt.list().autoPassGate,true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir,'web-sessions.json'),'utf8')).settings.autoPassGate,false);
  await delay(120);
  assert.deepEqual(webChanges,[false,true]);
  assert.deepEqual(roundtableChanges,[false,true]);
  restore();
});

const gateUrl='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
const gptHome='https://chatgpt.com/', chatUrl=gptHome+'c/abc';
const observing={cancelled:()=>false,onWait(){}};
function visit(wc,url,inPage=false) {
  wc.url=url;
  if (inPage) wc.emit('did-navigate-in-page',{},url,true);
  else { wc.emit('did-start-loading');wc.emit('did-navigate',{},url);wc.emit('did-stop-loading'); }
}
async function restoredChat(t,{inPage=false,encoded=false,actual=chatUrl}={}) {
  const {rt,web,views,loads}=fixture(t,null,{defaults:true});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  await tick();
  const wc=views[0].webContents;
  if(!encoded)visit(wc,chatUrl,inPage);
  visit(wc,encoded ? gateUrl+'?ori_url='+encodeURIComponent(Buffer.from(chatUrl).toString('base64')) : gateUrl);
  visit(wc,actual);
  return {id:a.members[0],wc,web,loads};
}
for (const kind of ['in-page','navigation','encoded destination']) test('review: follow up after '+kind+' returns to the current chat',async t=>{
  const {id,web,loads}=await restoredChat(t,{inPage:kind==='in-page',encoded:kind==='encoded destination'});
  assert.equal((await web.pageFor(id,{},observing)).restoredUrl,chatUrl);
  assert.equal((await web.pageFor(id,{},observing)).restoredUrl,undefined);
  assert.equal(loads.length,2);
});
test('review: a past gate allows an explicit new conversation from an empty editor',async t=>{
  const {id,web,loads,wc}=await restoredChat(t);
  const page=await web.pageFor(id,{fresh:true},observing);
  assert.equal(page.restoredUrl,undefined);
  assert.equal(wc.getURL(),gptHome);
  assert.equal(loads.length,3);
});
test('review: a mismatched return rejects that attempt without stranding the next one',async t=>{
  const {id,web,loads}=await restoredChat(t,{actual:gptHome+'c/other'});
  await assert.rejects(web.pageFor(id,{},observing),/网页对话已变化/);
  await web.pageFor(id,{fresh:true},observing);
  assert.equal(loads.length,3);
});
test('review: drafts in a restored conversation prevent navigation',async t=>{
  const {id,web,loads,wc}=await restoredChat(t);
  wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>code.startsWith('typeof')?true:{ready:true,draft:true,unused:false};
  await assert.rejects(web.pageFor(id,{fresh:true},observing),/草稿/);
  assert.equal(loads.length,2);
});
function timedDock(t,defaults=true,previousUrl='',holdFirst=false) {
  const expiry=[],pages=[],opened=[],counts={releases:0,clicks:0};
  const timeout=global.setTimeout;
  t.mock.method(global,'setTimeout',(fn,ms,...args)=>{
    if(ms!==120000)return timeout(fn,ms,...args);
    expiry.push(fn);return {unref(){}};
  });
  let visible=false, location=gateUrl,loading=false,finishLoad;
  const navigations=[];
  const {rt,web}=fixture(t,null,{defaults,env:{HUB_WEB_DOCK_SITES:'chatgpt'},createDock:opts=>({
    open:async id=>{opened.push(id);return {browserKey:'test',browserName:'Offline'};},
    close(){},dispose(){},placeOffscreen(){},
    cdpPageFor:async id=>{
      let dead=false;
      if(previousUrl)opts.onUrl(id,previousUrl);
      finishLoad=()=>{loading=false;opts.onLoaded?.(id);};
      const wc={
        getURL:()=>location,loadURL:async url=>{navigations.push(url);location=url;},isDestroyed:()=>dead,isLoading:()=>loading,profileInUse:()=>visible,
        executeJavaScriptInIsolatedWorld:async()=>({ready:true,unused:true}),
        evaluateGate:async code=>code.includes(',"arm",')?{x:20,y:30}:code.includes(',"hover",')?'hover':'ready',
        sendGateMouse:async p=>{
          if(p.type!=='mouseReleased')return;
          counts.clicks++;
          if(holdFirst==='loading'){location=gptHome;loading=true;opts.onUrl(id,location);return;}
          if(!holdFirst||counts.clicks>1)throw Error('lost receipt');
        },
        release:()=>{dead=true;counts.releases++;opts.onClosed(id,{reason:'window'});},
      };
      pages.push(wc);return wc;
    },
  })});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  return {rt,web,id:a.members[0],expiry,pages,opened,counts,navigations,
    visible:v=>{visible=v;},returned:url=>{location=url;},finishLoad:()=>finishLoad()};
}
test('dock gate observes the completed load even if the click returned before the editor',async t=>{
  const f=timedDock(t,false,'','loading');
  await delay(410);
  assert.equal(f.counts.clicks,1);
  f.finishLoad();await tick();
  assert.equal(f.web.warmInfo(f.id).warm,'ready');
  assert.equal(f.counts.clicks,1);
});
for(const quick of [false,true])test('resume gate after '+(quick?'rapid':'settled')+' toggle without resetting tries',async t=>{
  const f=timedDock(t,false,'',quick);
  await delay(400);
  assert.equal(f.counts.clicks,1);
  const toggle=()=>{
    f.rt.setGatePreference({autoPassGate:false});
    f.rt.setGatePreference({autoPassGate:true});
  };
  toggle();
  await delay(650);
  assert.equal(f.counts.clicks,2);
  toggle();await tick();
  assert.equal(f.counts.clicks,3);
  toggle();await tick();
  assert.equal(f.counts.clicks,3);
  assert.equal(f.web.warmInfo(f.id).gateTries,3);
});
test('review: a dock restored before the question may start a new chat',async t=>{
  const f=timedDock(t,true,chatUrl);
  await delay(380);
  f.returned(chatUrl);
  const page=await f.web.pageFor(f.id,{fresh:true},observing);
  assert.deepEqual(f.navigations,[gptHome]);
  page.wc.release();
});
test('review: a dock restored while waiting never reloads a different conversation',async t=>{
  const f=timedDock(t,true,chatUrl);
  await delay(380);
  await assert.rejects(f.web.pageFor(f.id,{fresh:true},{...observing,onWait(){f.returned(chatUrl);}}),/网页对话已变化/);
  assert.deepEqual(f.navigations,[]);
});
test('review: warm expiry defers when another window on the same profile is visible',async t=>{
  const f=timedDock(t);
  await delay(400);
  assert.equal(f.expiry.length,1);
  f.visible(true);
  f.expiry.shift()();
  assert.equal(f.counts.releases,0);
  f.visible(false);
  f.expiry.shift()();
  assert.equal(f.counts.releases,1);
});
test('review: consent after an expired dock gate obtains a new page',async t=>{
  const f=timedDock(t);
  await delay(400);
  f.expiry.shift()();
  assert.ok(f.pages[0].isDestroyed());
  f.rt.setGatePreference({autoPassGate:true});
  await delay(400);
  assert.equal(f.pages.length,2);
  assert.equal(f.counts.clicks,1);
  assert.equal(f.web.warmInfo(f.id).gateTries,1);
});
test('review: replacing a destroyed dock gate never resets the three-click ceiling',async t=>{
  const f=timedDock(t,false);
  await delay(400);
  assert.equal(f.counts.clicks,1);
  f.expiry.shift()();
  f.rt.setGatePreference({autoPassGate:true});
  await delay(400);
  assert.equal(f.counts.clicks,2);
  f.web.retryGate(f.id);
  await tick();
  assert.equal(f.counts.clicks,3);
  assert.throws(()=>f.web.retryGate(f.id),/3 次/);
  assert.equal(f.web.warmInfo(f.id).gateTries,3);
});

for (const mode of ['during answer','manual reread','wrong site','stop']) {
  test('read gate: '+mode,async t=>{
    let poll;
    t.mock.method(global,'setInterval',(fn,ms)=>{if(ms===1000)poll=fn;return {unref(){}};});
    const counts={sent:0,read:0,injected:0};
    const {rt,views,loads}=fixture(t,(wc,url)=>{
      if(url!==gptHome)return;
      let id, pending;
      wc.executeJavaScriptInIsolatedWorld=async (_,[{code}])=>{
        if(wc.url===gateUrl){counts.injected++;return null;}
        if(code.includes('.drain()')){
          const event=pending; pending=null;
          return event?[{type:'YZ_EVENT',requestId:id,sequence:1,url,...event}]:[];
        }
        if(code.startsWith('typeof'))return true;
        if(code.includes('probeComposer'))return {ready:true,unused:true};
        const msg=JSON.parse(code.slice('__hubLiteShim.call('.length,-1));
        id=msg.requestId;
        if(msg.type==='YZ_SEND'){
          counts.sent++;
          pending={status:mode==='manual reread'?'attention':'streaming',text:'回答前半段'};
        }
        if(msg.type==='YZ_REREAD'){
          counts.read++;
          pending={status:'done',text:'回答前半段和后半段'};
        }
        return {ok:true,baseline:{},url,fresh:true};
      };
    },{defaults:true});
    const {tableId}=rt.create({sites:['chatgpt','gemini']});
    rt.ask({tableId,text:'请介绍小区吞吐量。',fresh:true});
    const job=()=>rt.list().tables[0].rounds[0].jobs[0];
    const step=async()=>{poll();await tick();};
    await delay(400);
    await step();
    assert.equal(job().text,'回答前半段');
    const wc=views[0].webContents;
    visit(wc,gateUrl);
    const args={tableId,jobId:job().id};
    if(mode==='manual reread')await rt.rereadJob(args);
    await step();await step();
    if(mode==='stop')await rt.stop(args);
    assert.deepEqual(counts,{sent:1,read:0,injected:0});
    if(mode==='stop')return assert.equal(job().status,'stopped');
    assert.equal(job().status,mode==='manual reread'?'sent':'streaming');
    assert.equal(job().text,'回答前半段');
    visit(wc,mode==='wrong site'?'https://example.test/':gptHome);
    await step();await step();
    const wrong=mode==='wrong site';
    assert.deepEqual(counts,{sent:1,read:wrong?0:1,injected:0});
    assert.equal(job().status,wrong?'attention':'done');
    assert.equal(job().text,wrong?'回答前半段':'回答前半段和后半段');
    assert.equal(loads.length,2);
  });
}

test('manual gate retry explains a full shared budget',async t=>{
  const f=timedDock(t,false);
  await delay(400);
  assert.equal(f.counts.clicks,1);
  for(let i=0;i<9;i++)sharedBudget.take();
  assert.throws(()=>f.web.retryGate(f.id),{message:'点得太频繁，先等一分钟，或打开网页手动放行'});
  assert.equal(f.web.warmInfo(f.id).gateTries,1);
});

test('a dock waiting for shared quota survives the normal warm expiry until disabled',async t=>{
  const f=timedDock(t,false);
  for(let i=0;i<10;i++)sharedBudget.take(); // 只占满一分钟额度：等一下就有，继续算自动放行中
  await delay(400);
  assert.equal(f.web.warmInfo(f.id).warm,'gate');
  f.expiry.shift()();
  assert.equal(f.counts.releases,0);
  f.rt.setGatePreference({autoPassGate:false});
  f.expiry.shift()();
  assert.equal(f.counts.releases,1);
  assert.equal(f.counts.clicks,0);
});

// Exercise the real lease and visibility paths. Neither the browser nor the helper is launched.
async function leasedProfile(t) {
  const {PassThrough}=require('node:stream');
  const {createHash}=require('node:crypto');
  const {createWebDock}=require('../main/web-dock');
  const {Cdp}=require('../main/web-google-login');
  const pages=[
    {type:'page',targetId:'gpt',url:gptHome},
    {type:'page',targetId:'gem',url:'https://gemini.google.com/app'},
  ];
  const check={mode:'idle',closed:0,probed:[]};
  const cdp={on:()=>()=>{},close(){},async send(method,params,session){
    if(method==='Browser.close')check.closed++;
    if(method==='Target.getTargets'){check.lists=(check.lists||0)+1;return {targetInfos:pages};}
    if(method==='Target.attachToTarget')return {sessionId:params.targetId};
    if(method==='Page.getFrameTree')return {frameTree:{frame:{id:session,url:pages.find(p=>p.targetId===session).url}}};
    if(method==='Page.createIsolatedWorld')return {executionContextId:1};
    if(method==='Runtime.evaluate'){
      if(params.expression.startsWith('typeof'))return {result:{value:true}};
      check.probed.push(session);
      const mode=session==='gem'?check.mode:'idle';
      if(mode==='unreadable')throw Error('target unavailable');
      return {result:{value:{ready:true,unused:true,draft:mode==='draft',busy:mode==='busy',login:mode==='login'}}};
    }
    return {};
  }};
  t.mock.method(Cdp,'connect',async()=>cdp);
  t.mock.method(global,'fetch',async()=>({ok:true,json:async()=>({webSocketDebuggerUrl:'ws://127.0.0.1/devtools/mock'})}));
  let dock,pid=8200;
  const win={on(){},once(){},isDestroyed:()=>false,getContentBounds:()=>({x:0,y:0,width:1200,height:800}),
    getNativeWindowHandle:()=>Buffer.alloc(8),isFocused:()=>false};
  const spawnImpl=exe=>{
    const proc=Object.assign(new EventEmitter(),{pid:++pid,unref(){},kill(){this.emit('exit',0);}});
    if(!exe.includes('WebDockHelper'))return proc;
    for(const stream of ['stdin','stdout','stderr'])proc[stream]=new PassThrough();
    proc.stdin.on('data',chunk=>{
      const {rid}=JSON.parse(String(chunk));
      if(rid)proc.stdout.write(JSON.stringify({rid,ok:true,pid,hwnd:String(pid),windows:[]})+'\n');
    });
    return proc;
  };
  const {rt,web}=fixture(t,null,{env:{HUB_WEB_DOCK_SITES:'chatgpt,gemini'},getWindow:()=>win,
    now:()=>Date.now(),createDock:opts=>{
      const bin=path.join(opts.dataDir,'web-dock','bin');
      const hash=createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../tools/web-dock/WebDockHelper.cs'))).digest('hex').slice(0,12);
      fs.mkdirSync(bin,{recursive:true});
      fs.writeFileSync(path.join(bin,'WebDockHelper-'+hash+'.exe'),'');
      const chrome=path.join(bin,'chrome.exe');fs.writeFileSync(chrome,'');
      return dock=createWebDock({...opts,env:{HUB_WEB_DOCK_BROWSER:chrome},spawnImpl});
    }});
  const {tables:[a]}=rt.create({sites:['chatgpt','gemini']});
  const leases=await Promise.all(a.members.map(id=>web.pageFor(id)));
  assert.equal(leases.length,2);
  check.probed=[];
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const step=async ms=>{t.mock.timers.tick(ms);await tick();};
  const show=()=>assert.ok(dock.place(a.members[0],{x:0,y:0,width:600,height:400}));
  const hide=()=>dock.hide(a.members[0]);
  return {check,step,show,hide,pages,dock,web,rt,tableId:a.id,ids:a.members,release:()=>leases.forEach(({wc})=>wc.release())};
}
test('dock idle: switching or covering the page restarts a continuous ten-minute grace period',async t=>{
  const f=await leasedProfile(t);
  f.release();f.show();await f.step(300);
  f.check.mode='draft';
  f.hide();await f.step(2000);
  assert.equal(f.check.closed,0);
  f.show();await f.step(599000);f.hide();await f.step(599999);
  assert.equal(f.check.closed,0);
  assert.ok(f.ids.every(id=>f.dock.has(id)));
  f.check.mode='idle';
  await f.step(1);
  assert.equal(f.check.closed,1);
  assert.deepEqual(f.check.probed.sort(),['gem','gpt']);
});
test('dock idle: menu hide and offscreen placement do not discard a draft',async t=>{
  const f=await leasedProfile(t);
  f.release();
  f.web.show({id:f.ids[0],bounds:{x:0,y:0,width:600,height:400}});
  f.check.mode='draft';
  await f.step(300);
  f.web.setVisible(false);await f.step(2000);
  f.web.setVisible(true);
  assert.ok(f.dock.state(f.ids[0])?.shown);
  f.dock.placeOffscreen(f.ids[0]);
  await f.step(600000);
  assert.equal(f.check.closed,0);
  assert.ok(f.check.probed.includes('gem'));
  f.web.setVisible(true);
  assert.ok(f.dock.state(f.ids[0])?.shown);
});
for(const mode of ['draft','busy','login','unreadable','login-url'])test('dock idle: protect the other page on '+mode,async t=>{
  const f=await leasedProfile(t);
  f.show();f.hide();
  f.check.mode=mode;
  if(mode==='login-url')f.pages[1].url='https://gemini.google.com/login';
  await f.step(120000);
  f.release();await f.step(300);
  assert.equal(f.check.closed,0);
  await f.step(479700);
  assert.equal(f.check.closed,0);
  assert.ok(f.ids.every(id=>f.dock.has(id)));
  if(mode!=='login-url')assert.ok(f.check.probed.includes('gem'));
  f.check.mode='idle';f.pages[1].url='https://gemini.google.com/app';
  await f.step(60000);
  assert.equal(f.check.closed,1);
});
test('dock idle: untouched background pages keep normal release timing',async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  assert.equal(f.check.closed,1);
  assert.deepEqual(f.check.probed,[]);
});
test('dock idle: closing the last table releases an idle hidden browser without the ten-minute wait',async t=>{
  const f=await leasedProfile(t);
  f.release();f.show();await f.step(300);f.hide();await f.step(1000);
  assert.equal(f.check.closed,0);
  f.check.mode='draft';
  f.rt.remove({tableId:f.tableId,closeMembers:false});await f.step(300);
  assert.equal(f.check.closed,0,'a draft is still protected');
  f.check.mode='idle';await f.step(60000);
  assert.equal(f.check.closed,1);
});
test('dock idle: closing a table leaves a visible browser alone until it is hidden',async t=>{
  const f=await leasedProfile(t);
  f.release();f.show();await f.step(300);
  f.rt.remove({tableId:f.tableId,closeMembers:false});await f.step(900000);
  assert.equal(f.check.closed,0);
  f.hide();await f.step(300);
  assert.equal(f.check.closed,1);
});
test('dock idle: another table on the same browser keeps the ten-minute grace period',async t=>{
  const f=await leasedProfile(t);
  f.release();f.show();await f.step(300);f.hide();
  f.rt.create({members:f.ids});
  f.rt.remove({tableId:f.tableId,closeMembers:false});await f.step(300000);
  assert.equal(f.check.closed,0);
});
test('dock idle: a roundtable that takes the browser back restores the ten-minute grace period',async t=>{
  const f=await leasedProfile(t);
  f.release();f.show();await f.step(300);
  f.rt.remove({tableId:f.tableId,closeMembers:false});
  f.rt.create({members:f.ids});
  f.hide();await f.step(300000);
  assert.equal(f.check.closed,0);
});
test('dock target: windows opening together wait for their address instead of failing',async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  // Both windows exist but neither has committed its address yet.
  const real=f.pages.map(p=>p.url);
  f.pages.forEach(p=>{p.url='';});
  const {tables}=f.rt.create({sites:['chatgpt','gemini']});
  const ids=tables[0].members;
  const settled=ids.map(()=>'waiting');
  ids.forEach((id,i)=>f.web.pageFor(id).then(({wc})=>{settled[i]=wc.getURL();},e=>{settled[i]=e.message;}));
  for(let i=0;i<20;i++)await f.step(250);
  assert.ok(settled.every(x=>x==='waiting'),'still looking: '+settled);
  f.pages.forEach((p,i)=>{p.url=real[i];});
  for(let i=0;i<8;i++)await f.step(250);
  assert.deepEqual(settled,real);
});
test('dock target: never takes over another site when its own page is gone',async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  const gem=f.pages[1];f.pages.splice(0);
  const {tables}=f.rt.create({sites:['chatgpt','gemini']});
  const id=tables[0].members[0];
  let got='waiting';
  f.web.pageFor(id).then(({wc})=>{got=wc.getURL();},e=>{got=e.message;});
  await f.step(500);
  f.pages.push(gem);   // only the other member's page is left
  for(let i=0;i<100;i++)await f.step(250);   // preload attempt, then the question's own attempt
  assert.match(got,/未找到对应的真浏览器页面/);
});
test('dock port: stopping while the port is awaited never touches the browser again',async t=>{
  const f=await leasedProfile(t);
  t.mock.method(global,'fetch',async()=>{throw Error('ECONNREFUSED');});
  let stopped=false;const before=f.check.lists,closed=f.check.closed;
  const asked=f.dock.cdpPageFor(f.ids[0],{siteUrl:gptHome,cancelled:()=>stopped}).then(()=>'page',e=>e.message);
  await f.step(250);await f.step(250);
  stopped=true;
  for(let i=0;i<4;i++)await f.step(250);
  assert.equal(await asked,'已停止');
  assert.deepEqual([f.check.lists,f.check.closed],[before,closed]);
});
test('dock target: closing the table stops the search for its pages',async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  f.pages.forEach(p=>{p.url='';});
  const {tableId}=f.rt.create({sites:['chatgpt','gemini']});
  for(let i=0;i<4;i++)await f.step(250);
  assert.ok(f.check.lists>2);
  f.rt.remove({tableId,closeMembers:false});await f.step(250);await f.step(300);   // 收口时会数一遍还剩几页，只此一次
  const before=f.check.lists;
  for(let i=0;i<8;i++)await f.step(250);
  assert.equal(f.check.lists,before);
});
for(const [left,url,claimed] of [['an unrelated page','https://docs.example.com/x',false],['a GitHub repository','https://github.com/some/repo',false],['GitHub sign-in','https://github.com/login/oauth/authorize',true],['the login page','https://auth.openai.com/log-in',true]])
test('dock target: with every other page accounted for, '+left+(claimed?' is accepted':' is left alone'),async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  const [gpt,gem]=f.pages.splice(0);
  f.pages.push(gem);
  const {tables}=f.rt.create({sites:['chatgpt','gemini']});
  const [a,b]=tables[0].members;
  for(let i=0;i<50;i++)await f.step(250);
  f.pages.push({...gpt,url});
  let got='waiting';
  f.dock.cdpPageFor(a).then(wc=>{got=wc.getURL();},e=>{got=e.message;});
  for(let i=0;i<50;i++)await f.step(250);
  if(claimed)assert.equal(got,url);else assert.match(got,/未找到对应的真浏览器页面/);
  assert.ok(b);
});
test('dock port: a debug port that comes up after the window is waited for',async t=>{
  const f=await leasedProfile(t);
  f.release();await f.step(300);
  let down=8;
  const up=global.fetch;
  t.mock.method(global,'fetch',async(...a)=>{if(down-->0)throw Error('ECONNREFUSED');return up(...a);});
  const {tableId}=f.rt.create({sites:['chatgpt','gemini']});
  for(let i=0;i<30;i++)await f.step(250);
  assert.deepEqual(f.rt.state().tables.find(x=>x.id===tableId).memberInfo.map(m=>m.warm),['ready','ready']);
});
