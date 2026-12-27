'use strict';
const assert=require('node:assert/strict'), fs=require('node:fs'), path=require('node:path'), os=require('node:os'), net=require('node:net');
const {launchIsolatedHub,gracefulQuit}=require('./helpers/hub-launcher');
const {connectFirstPage}=require('./helpers/cdp-client');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-dialog-'));
  const dataDir=path.join(root,'data');fs.mkdirSync(dataDir);
  const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
  let hub, client;
  try{
    hub=await launchIsolatedHub({label:'decision-test',windowMode:'hidden',dataDir,port,entryPath:path.join(__dirname,'fixtures/hub-decision-app.js')});
    const seen=new Set();
    for (const [idx,act] of ['escape','0','1','0'].entries()) {
      client=await connectFirstPage(hub,t=>t.type==='page'&&t.url.endsWith('/hub-decision.html')&&!seen.has(t.id)&&seen.add(t.id),{waitMainMs:17000});
      for (let i=0;i<80 && !await client.eval("!!document.querySelector('#actions button')");i++)await pause(80);
      const state=await client.eval(`({primary:document.activeElement.dataset.index,
        html:!!document.querySelector('#title b'),title:document.title,
        buttons:document.querySelectorAll('#actions button').length,
        overflow:document.documentElement.scrollWidth-innerWidth, node:typeof require})`);
      console.log(idx,JSON.stringify(state));
      assert.equal(state.node,'undefined');assert.equal(state.overflow,0);assert.equal(state.html,false);
      assert.equal(state.buttons,[3,4,2,2][idx]);
      if(idx===3)assert.equal(state.primary,'1');
      if(process.argv[2]){
        await pause(200);
        const png=await client.send('Page.captureScreenshot',{format:'png'});
        fs.writeFileSync(path.join(process.argv[2],'20261226-main-decision-'+idx+'.png'),Buffer.from(png.data,'base64'));
      }
      const script=act==='escape' ? "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))" :
        (idx===2?'document.querySelector("#check").click();':'')+'document.querySelector("[data-index=\''+act+'\']").click()';
      await client.eval('setTimeout(()=>{'+script+'},50);true');
      await pause(340);client.close();client=null;
    }
    // 先核对四次选择全部落地，再验进程正常退出。隐藏的父窗口也要走完整清理。
    const results=path.join(dataDir,'choices.jsonl');
    const count=()=>fs.existsSync(results)?fs.readFileSync(results,'utf8').trim().split('\n').filter(Boolean).length:0;
    for(let t=0;t<150 && hub.isAlive() && count()<4;++t)await pause(100);
    assert.equal(count(),4,'last confirmation was not delivered');
    for(let t=0;t<200 && hub.isAlive();++t)await pause(100);
    assert.equal(hub.exitCode(),0);
    const lines=fs.readFileSync(path.join(dataDir,'choices.jsonl'),'utf8').trim().split('\n').map(t=>JSON.parse(t));
    assert.deepEqual(lines.map(x=>x.response),[2,0,1,0]);assert.deepEqual(lines.map(x=>x.checkboxChecked),[false,false,true,false]);
    console.log('PASS decision app',JSON.stringify(lines));
  }catch(error){console.error(error,hub?.log?.().slice(-6));throw error;}
  finally{client?.close();if(hub){fs.writeFileSync(path.join(dataDir,'abort'),'stop');await gracefulQuit(hub,{allowAlreadyExited:true});}if(!hub?.isAlive())fs.rmSync(root,{recursive:true,force:true,maxRetries:3});}
})().catch(e=>{console.error(e);process.exitCode=1;});
