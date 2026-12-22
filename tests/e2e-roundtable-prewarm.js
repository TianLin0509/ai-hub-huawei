'use strict';
// Exercise the real session manager and page code with headless Chromium and loopback HTTP.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os'), http=require('node:http');
const {EventEmitter}=require('node:events');
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const root=process.env.ROUND_TABLE_BASE || path.join(__dirname,'..');
const {createWebSessions}=require(path.join(root,'main/web-sessions'));
const {createWebRoundtable}=require(path.join(root,'main/web-page-agent'));
async function delayedHistory(context,url) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'rt-history-'));
  const members=['late','mismatch'];
  const jobs=members.map(id=>({id,member:id,status:'attention',phase:'attempted',prompt:'继续',url,
    baseline:{count:0,userCount:0,userKey:null,lastHash:'',url}}));
  fs.writeFileSync(path.join(dataDir,'web-roundtables.json'),JSON.stringify({tables:[
    {id:'history',members,rounds:[{kind:'ask',jobs}]},
  ]}));
  let blocked=true,sends=0,rt,timer;
  const pages={},counts={late:0,mismatch:0},first={},ended={};
  try {
    for(const id of members){
      const page=await context.newPage();
      await page.goto(url);
      pages[id]=page;
    }
    const web={
      state:()=>({items:members.map(id=>({id,site:'deepseek'}))}),
      pageFor:async id=>({wc:{
        getURL:()=>blocked?'http://114.114.114.114:9421/proxycontrolwarn/warning.html':pages[id].url(),
        isLoading:()=>false,isDestroyed:()=>false,
        executeJavaScriptInIsolatedWorld:async (_,[{code}])=>{
          assert.ok(!blocked);
          if(code.startsWith('__hubLiteShim.call(')){
            if(code.includes('YZ_SEND'))sends++;
            if(code.includes('YZ_REREAD')){counts[id]++;first[id]??=Date.now();}
          }
          return pages[id].evaluate(code);
        },
      }}),
    };
    let finish;
    const result=new Promise((resolve,reject)=>{
      finish=resolve;
      timer=setTimeout(()=>reject(Error('history recovery timed out')),35000);
    });
    rt=createWebRoundtable({web,dataDir,onChanged:s=>{
      if(blocked)return;
      const rows=s.tables[0].rounds[0].jobs;
      for(const row of rows)if(['done','attention'].includes(row.status))ended[row.id]??=Date.now();
      if(ended.late&&ended.mismatch)finish(rows);
    }});
    for(const jobId of members)await rt.rereadJob({tableId:'history',jobId});
    const markup=question=>'<article data-role="user">'+question+'</article><article data-role="assistant" data-status="completed">完整回答</article>';
    await pages.mismatch.locator('main').evaluate((el,html)=>{el.innerHTML=html;},markup('另一个问题'));
    await pages.late.locator('main').evaluate((el,html)=>{setTimeout(()=>{el.innerHTML=html;},5000);},markup('继续'));
    blocked=false;
    const [late,wrong]=await result;
    const waited=ended.mismatch-first.mismatch;
    console.log('history delay 5000ms',late.status,'mismatch',wrong.status,'waitMs',waited,'reads',counts,'sends',sends);
    assert.equal(late.status,'done');
    assert.match(late.text,/完整回答/);
    assert.equal(wrong.status,'attention');
    assert.match(wrong.error,/不属于本轮/);
    assert.ok(waited>=15000&&waited<18000);
    assert.equal(sends,0);
  } finally {
    clearTimeout(timer);rt?.dispose();
    for(const page of Object.values(pages))await page.close();
    fs.rmSync(dataDir,{recursive:true,force:true});
  }
}
async function main() {
  const server=http.createServer((req,res)=>setTimeout(()=>{
    res.setHeader('Content-Type','text/html');
    res.end('<main><textarea id="chat-input" class="ql-editor" contenteditable="true"></textarea></main>');
  },400));
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'rt-warm-'));
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking']});
  try {
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const url='http://127.0.0.1:'+server.address().port+'/';
    const context=await browser.newContext();
    await context.route('**/*',r=>r.request().url().startsWith(url)?r.continue():r.abort());
    const pages=await Promise.all([context.newPage(),context.newPage()]);
    const views=[];
    class View {
      constructor(){
        const page=pages[views.length];
        views.push(this);
        this.loads=0;
        const wc=this.webContents=Object.assign(new EventEmitter(),{
          isDestroyed:()=>false,close(){},isLoading:()=>!!wc.loading,getURL:()=>page.url(),
          loadURL:async u=>{
            this.loads++;wc.loading=true;wc.emit('did-start-loading');
            await page.goto(u);
            wc.loading=false;wc.emit('did-stop-loading');
          },
          setWindowOpenHandler(){},executeJavaScriptInIsolatedWorld:(_,[{code}])=>page.evaluate(code),
          executeJavaScript:code=>page.evaluate(code),
        });
      }
      setBackgroundColor(){} setVisible(){} setBounds(){}
    }
    const web=createWebSessions({dataDir,env:{CLAUDE_HUB_DATA_DIR:dataDir,HUB_WEB_SESSIONS_FIXTURE_URL:url},
      getWindow:()=>({isDestroyed:()=>false,isFocused:()=>false,contentView:{children:views,removeChildView(){}}}),
      WebContentsView:View,session:{fromPartition:()=>({getUserAgent:()=>'',setPermissionCheckHandler(){},setPermissionRequestHandler(){}})}});
    const rt=createWebRoundtable({dataDir,web});
    try {
      const {tables:[a]}=rt.create({sites:['deepseek','gemini']});
      await new Promise(r=>setTimeout(r,1200));
      const start=Date.now();
      await Promise.all(a.members.map(id=>web.pageFor(id,{fresh:true})));
      console.log(JSON.stringify({fixedDelayMs:400,thinkMs:1200,waitMs:Date.now()-start,navigations:views.map(v=>v.loads)}));
      assert.deepEqual(views.map(v=>v.loads),[1,1]);
      await pages[0].fill('textarea','draft');
      await assert.rejects(web.pageFor(a.members[0],{fresh:true}),/草稿/);
      assert.equal(views[0].loads,1);
      assert.equal(await pages[0].inputValue('textarea'),'draft');
      console.log('PASS first question preserves an existing draft');
      const probe=()=>pages[0].evaluate(()=>__hubLiteShim.probeComposer('deepseek'));
      assert.equal((await probe()).draft,true);
      await pages[0].fill('textarea','');
      await pages[0].locator('main').evaluate(el=>el.setAttribute('aria-busy','true'));
      assert.equal((await probe()).busy,true);
      await pages[0].locator('main').evaluate(el=>el.removeAttribute('aria-busy'));
      const idle=await probe();
      assert.ok(idle.ready && !idle.draft && !idle.busy && !idle.login);
      console.log('PASS distinguish draft, generating, and idle before profile release');
    } finally {rt.dispose();web.dispose();}
    await delayedHistory(context,url);
  } finally {await browser.close(); server.close();fs.rmSync(dataDir,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
