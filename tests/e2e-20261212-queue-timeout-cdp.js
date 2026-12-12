'use strict';
// 隔离 Electron 和真实输入框，模拟计时中断与终端提交，检查超时和按钮行为。
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), net = require('node:net');
const { launchIsolatedHub, gracefulQuit } = require('./helpers/hub-launcher');
const { connectFirstPage } = require('./helpers/cdp-client');
const delay = ms => new Promise(r => setTimeout(r, ms));
const port = () => new Promise(resolve => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
(async () => {

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-expiry-'));
  const data = path.join(root, 'data'), cwd = path.join(root, 'work'), bin = path.join(root, 'bin');
  for (const dir of [data, cwd, bin]) fs.mkdirSync(dir);
  const id = 'queue-expiry-test', ccSessionId = '77777777-7777-4777-8777-777777777777';
  const transcriptPath = path.join(cwd, ccSessionId + '.jsonl');
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nexit /b 0\r\n');
  fs.writeFileSync(transcriptPath, JSON.stringify({type:'user', uuid:'u1', sessionId:ccSessionId, cwd, timestamp:new Date().toISOString(), message:{role:'user',content:'排队测试'}})+'\n');
  fs.writeFileSync(path.join(data,'state.json'),JSON.stringify({version:1,cleanShutdown:true,meetings:[],sessions:[
    {schemaVersion:1,hubId:id,kind:'claude',title:'排队测试',cwd,ccSessionId,transcriptPath,lastMessageTime:Date.now(),updatedAt:Date.now()}
  ]}));
  let hub, c;
  try {
    const key = Object.keys(process.env).find(k=>k.toLowerCase()==='path');
    hub = await launchIsolatedHub({dataDir:data,port:await port(),windowMode:'hidden',label:'queue-expiry',extraEnv:{
      [key]:bin+path.delimiter+process.env[key], AI_HUB_WORKSPACE_ROOT:cwd, CLAUDE_CONFIG_DIR:path.join(root,'claude'),
      CODEX_HOME:path.join(root,'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE:'1',HUB_SESSION_SEARCH_PREWARM:'0',
      CLAUDE_HUB_ASSISTANT_TIMER:'0', CLAUDE_HUB_FORUM_TIMER:'0', HUB_ASSISTANT_PREWARM:'0',
    }});
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    const wait = async expr => {
      for(let i=0;i<120;i++){ if(await c.eval(expr).catch(()=>false)) return; await delay(150); }
      throw Error('Timeout '+expr);
    };
    await wait("typeof selectSession==='function' && sessions.has('queue-expiry-test')");
    await c.eval("selectSession('queue-expiry-test')");
    const box = 'document.querySelector(\'.floating-input-bar[data-session-id="queue-expiry-test"] .floating-input-box\')';
    await wait('!!'+box+'?.offsetWidth && !!'+box+'?._nativeDraftController');
    await c.eval(`window.sid='queue-expiry-test';window.barNow=()=>liveFloatingBar(sid);window.sentTest=[];`);
    const enqueue = async () => c.eval(`(()=>{
      const b=barNow();
      b._deferredFire=(text,mode,skill,reason,attempt)=>{sentTest.push([text,mode]);deferredSendQueue().settle(sid,attempt);};
      b._deferSend('/mcp','answering',()=>false,{mode:'terminal-command'});
      return deferredSendQueue().get(sid).needsComposer;
    })()`);
    const click = async label => {
      const selector = '.composer-queued-note.is-deferred button';
      await c.eval("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))");
      const target = await c.eval(`(()=>{
        const el=[...barNow().querySelectorAll('${selector}')].find(e=>e.textContent===${JSON.stringify(label)});
        if(!el)return null;
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
        return {x,y,visible:el===hit,hit:hit?.className};
      })()`);
      assert.ok(target?.visible,label+' '+JSON.stringify(target));
      for(const type of ['mousePressed','mouseReleased']) await c.send('Input.dispatchMouseEvent',{type,x:target.x,y:target.y,button:'left',clickCount:1});
    };
    assert.equal(await enqueue(),true);
    // 将原条目的起点前移，模拟系统待机。走生产 tick 和真实按钮，不等待一分钟。
    const expire = () => c.eval(`(()=>{
      const q=deferredSendQueue(), entry=q.get(sid);
      entry.since-=65000; entry.lastTry-=65000;
      q.tick(); q.tick();
      return [entry.state,sentTest.length,barNow().querySelector('.composer-queued-note')?.textContent];
    })()`);
    const first=await expire();
    assert.deepEqual(first.slice(0,2),['stuck',0]);
    assert.match(first[2],/60 秒/);
    await click('重试');
    assert.deepEqual(await c.eval('sentTest'),[['/mcp','terminal-command']]);
    assert.equal(await enqueue(),true);
    assert.deepEqual((await expire()).slice(0,2),['stuck',1]);
    await c.eval('barNow().querySelector(".floating-input-box").focus()');
    await c.send('Input.insertText',{text:'下一条草稿'});
    await click('取消');
    const result=await c.eval(`(()=>{
      const text=readContenteditablePlainText(barNow().querySelector('.floating-input-box'));
      return {text,sends:sentTest.length,queued:deferredSendQueue().has(sid)};
    })()`);
    assert.match(result.text,/下一条草稿/);
    assert.match(result.text,/\/mcp/);
    assert.equal(result.sends,1);
    assert.equal(result.queued,false);
    console.log('PASS',result);
  } finally { c?.close(); if (hub) await gracefulQuit(hub); }
})().catch(e=>{console.error(e.stack,e.logTail||'');process.exitCode=1;});