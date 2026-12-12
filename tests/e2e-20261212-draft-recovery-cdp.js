'use strict';
// 隔离 Electron，休眠会话的真实输入框和 SQLite。模拟一次写失败，另一窗口用第二次 IPC 写入。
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
  const clean = process.argv.includes('--clean');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-recovery-'));
  const data = path.join(root, 'data'), cwd = path.join(root, 'work'), bin = path.join(root, 'bin');
  for (const dir of [data, cwd, bin]) fs.mkdirSync(dir);
  const id = 'draft-recovery-test', ccSessionId = '77777777-7777-4777-8777-777777777777';
  const transcriptPath = path.join(cwd, ccSessionId + '.jsonl');
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\nexit /b 0\r\n');
  fs.writeFileSync(transcriptPath, JSON.stringify({type:'user', uuid:'u1', sessionId:ccSessionId, cwd, timestamp:new Date().toISOString(), message:{role:'user',content:'草稿测试'}})+'\n');
  const otherId = 'draft-recovery-other', otherUuid = '88888888-8888-4888-8888-888888888888';
  const otherPath = path.join(cwd, otherUuid + '.jsonl');
  fs.writeFileSync(otherPath, JSON.stringify({type:'user',uuid:'u2',sessionId:otherUuid,cwd,timestamp:new Date().toISOString(),message:{role:'user',content:'切换测试'}})+'\n');
  fs.writeFileSync(path.join(data,'state.json'),JSON.stringify({version:1,cleanShutdown:true,meetings:[],sessions:[
    {schemaVersion:1,hubId:otherId,kind:'claude',title:'切换测试',cwd,ccSessionId:otherUuid,transcriptPath:otherPath,lastMessageTime:Date.now()-5000,updatedAt:Date.now()-5000},
    {schemaVersion:1,hubId:id,kind:'claude',title:'草稿测试',cwd,ccSessionId,transcriptPath,lastMessageTime:Date.now(),updatedAt:Date.now()}
  ]}));
  let hub, c;
  try {
    const key = Object.keys(process.env).find(k=>k.toLowerCase()==='path');
    hub = await launchIsolatedHub({dataDir:data,port:await port(),windowMode:'hidden',label:'draft-recovery',extraEnv:{
      AI_HUB_CARD_STYLE:clean?'clean':'classic', [key]:bin+path.delimiter+process.env[key], AI_HUB_WORKSPACE_ROOT:cwd, CLAUDE_CONFIG_DIR:path.join(root,'claude'),
      CODEX_HOME:path.join(root,'codex'), HUB_SESSION_SEARCH_DISABLE_NATIVE:'1',HUB_SESSION_SEARCH_PREWARM:'0',
      CLAUDE_HUB_ASSISTANT_TIMER:'0', CLAUDE_HUB_FORUM_TIMER:'0', HUB_ASSISTANT_PREWARM:'0',
    }});
    c = await connectFirstPage(hub);
    await c.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    const wait = async expr => {
      for(let i=0;i<120;i++){ if(await c.eval(expr).catch(()=>false)) return; await delay(150); }
      throw Error('Timeout '+expr);
    };
    await wait("typeof selectSession==='function' && sessions.has('draft-recovery-test')");
    await c.eval("selectSession('draft-recovery-test')");
    const box = 'document.querySelector(\'.floating-input-bar[data-session-id="draft-recovery-test"] .floating-input-box\')';
    await wait('!!'+box+'?.offsetWidth && !!'+box+'?._nativeDraftController');
    await c.eval(`(async()=>{
      window.testBox=${box}; window.testCtrl=testBox._nativeDraftController; await testCtrl.ready;
      window.draftId='draft-recovery-test'; window.readDisk=async()=> (await ipcRenderer.invoke('native-draft:read',{sessionId:draftId})).record;
      window.failNext=false; const invoke=ipcRenderer.invoke.bind(ipcRenderer);
      ipcRenderer.invoke=(ch,...args)=>{
        if(ch===window.stallNext){window.stallNext=null;return new Promise(resolve=>{window.rejectSlow=()=>resolve({ok:false,error:'模拟慢盘',code:'SQLITE_BUSY'})})}
        if(ch==='native-draft:save' && failNext){failNext=false;return Promise.resolve({ok:false,error:'临时写入失败',code:'SQLITE_BUSY'})}return invoke(ch,...args)};
      testBox.focus();
    })()`);
    const type = async text => {
      await c.eval('testBox.focus()');
      await c.send('Input.insertText',{text});
      await c.eval('testCtrl.flush().catch(()=>{})');
    };
    const disk = () => c.eval('readDisk()');
    await type('第一段');
    assert.equal((await disk()).text,'第一段');
    console.log('输入框正常保存',await c.eval('JSON.stringify([document.documentElement.dataset.cardStyle,testBox.getBoundingClientRect()])'));
    await c.eval('window.failNext=true');
    await type('甲');
    await wait("testBox.dataset.draftState==='failed'");
    await type('乙');
    console.log('故障后继续输入',await disk());
    assert.equal((await disk()).text,'第一段甲乙');
    await c.eval(`(async()=>ipcRenderer.invoke('native-draft:save',{sessionId:draftId,revision:(await readDisk()).revision,text:'另一份稿'}))()`);
    await type('丙');
    await wait("testBox.dataset.draftState==='failed'");
    await c.eval('testBox.focus();document.execCommand("selectAll");document.execCommand("delete")');
    await c.eval('testCtrl.flush().catch(()=>{})');
    assert.equal(await c.eval('testBox.textContent'),'');
    console.log('冲突后清空',await disk());
    assert.equal((await disk()).text,'另一份稿');
    const click = async (x,y) => {
      for (const type of ['mousePressed','mouseReleased']) await c.send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    };
    const clickRetry = async (stall = false) => {
      let selector = '.native-draft-error:not([hidden]) .native-draft-retry';
      if (clean && await c.eval("!!document.querySelector('#cp-pop.cp-pop-notes')")) {
        selector = '#cp-pop.cp-pop-notes button[data-cp-note]:last-child';
      } else if (clean) {
        const dot = '.floating-input-bar.visible .cp-note-dot';
        await wait("!!document.querySelector('"+dot+"')?.offsetWidth");
        const pos = await c.eval("document.querySelector('"+dot+"').getBoundingClientRect().toJSON()");
        await click(pos.x+pos.width/2,pos.y+pos.height/2);
        selector = '#cp-pop.cp-pop-notes button[data-cp-note]:last-child';
        await wait("!!document.querySelector('"+selector+"')?.offsetWidth");
      }
      // 等底栏完成第一次布局，之后以真实命中测试检查按钮有没有被遮挡。
      await c.eval('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      const rect = await c.eval(`(()=>{const el=document.querySelector('${selector}');if(!el)return {state:testBox.dataset.draftState,note:document.querySelector('.native-draft-error')?.textContent};
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        return {x,y,label:el.textContent,hit:document.elementFromPoint(x,y)?.outerHTML?.slice(0,170),visible:document.elementFromPoint(x,y)===el};})()`);
      assert.ok(rect?.visible,JSON.stringify(rect));
      await click(rect.x,rect.y);
      if (stall) {
        const action = "document.querySelector('"+selector+"')";
        await wait(action+"?.disabled && "+action+"?.textContent.includes('正在')");
        await delay(260);
        assert.equal(await c.eval(action+".disabled"), true);
        await c.eval("window.rejectSlow()");
        await wait("testBox.dataset.draftState==='failed' && !"+action+"?.disabled");
        const note = clean ? '#cp-pop.cp-pop-notes' : '.native-draft-error:not([hidden])';
        await wait("document.querySelector('"+note+"')?.textContent.includes('重试失败')");
        console.log('慢盘再次失败，保留可点按钮', await c.eval(action+".textContent"));
      } else {
        await wait("testBox.dataset.draftState==='saved'");
        if (clean) await wait("!document.querySelector('#cp-pop.cp-pop-notes')");
      }
      return rect.label;
    };
    // 唤醒和切回会话时会重建输入栏，失败提示应随草稿一起回来。
    const remount = async () => {
      const info = await c.eval(`(async()=>{
        const old = testBox;
        showTerminal(draftId,{focus:false});
        await Promise.resolve();
        window.testBox=${box};
        return {replaced:old!==testBox,same:testCtrl===testBox._nativeDraftController,
          note:!!testBox.closest('.floating-input-bar').querySelector('.native-draft-error:not([hidden])')};
      })()`);
      assert.deepEqual(info,{replaced:true,same:true,note:true});
    };
    await remount();
    await c.eval("window.stallNext='native-draft:read'");
    assert.equal(await clickRetry(true),'取回草稿');
    assert.equal(await clickRetry(),'重试读取');
    assert.equal(await c.eval('testBox.textContent'),'另一份稿');
    await c.eval("testBox.focus();window.failNext=true");
    await type('新');
    await c.eval('testBox.blur()');
    await wait("testBox.dataset.draftState==='failed'");
    const text = await c.eval('testBox.textContent');
    assert.ok(text.includes('新'));
    await remount();
    await c.eval("window.stallNext='native-draft:save'");
    assert.equal(await clickRetry(true),'重试保存');
    assert.equal(await clickRetry(),'重试保存');
    assert.equal((await disk()).text,text);
    assert.equal(await c.eval("!!document.querySelector('.native-draft-error:not([hidden])')"),false);
    // 重新加载界面，确认显示的是最后重试成功的文字。
    await c.send('Page.reload');
    await wait("typeof window.testBox==='undefined' && typeof selectSession==='function' && sessions.has('draft-recovery-test')");
    await c.eval("selectSession('draft-recovery-test')");
    await wait('!!'+box+'?.offsetWidth && !!'+box+'?._nativeDraftController');
    await c.eval(box+'._nativeDraftController.ready');
    assert.equal(await c.eval(box+'.textContent'), text);
    // 用另一份会话记录切走再切回，检查两个真实输入框与落盘记录各自独立。
    const select = async sid => {
      await c.eval("selectSession('"+sid+"')");
      const visibleBox = "document.querySelector('.floating-input-bar.visible[data-session-id=\""+sid+"\"] .floating-input-box')";
      await wait('!!'+visibleBox+'?.offsetWidth && !!'+visibleBox+'?._nativeDraftController');
      await c.eval(`(async()=>{window.testBox=${visibleBox};window.testCtrl=testBox._nativeDraftController;await testCtrl.ready;})()`);
    };
    await select(otherId);
    await type('乙会话的独立草稿');
    await select(id);
    assert.equal(await c.eval('testBox.textContent'),text);
    await select(otherId);
    assert.equal(await c.eval('testBox.textContent'),'乙会话的独立草稿');
    // 真按钮 → sendInput → IPC 边界。仅替换实际模型提交，杜绝测试往外发消息。
    await c.eval(`(()=>{
      const invoke=ipcRenderer.invoke.bind(ipcRenderer);
      window.submitted=[];
      window.readSaved=async sid=>(await invoke('native-draft:read',{sessionId:sid})).record;
      ipcRenderer.invoke=(ch,...args)=>{
        if(ch==='session:send-prompt'){
          const {sessionId,text}=args[0];submitted.push({sessionId,text});
          return Promise.resolve({ok:true});
        }
        return invoke(ch,...args);
      };
    })()`);
    const send = async (sid, expected, count) => {
      const rect=await c.eval(`(()=>{
        sessions.get('${sid}').status='running';
        const el=testBox.closest('.floating-input-bar').querySelector('.floating-input-send');
        const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
        return {x,y,hit:el.contains(document.elementFromPoint(x,y)),disabled:el.disabled};
      })()`);
      assert.ok(rect.hit && !rect.disabled,JSON.stringify(rect));
      await click(rect.x,rect.y);
      await wait('submitted.length==='+count+' && !testBox.textContent');
      await c.eval('testCtrl.flush()');
      assert.deepEqual(await c.eval('submitted.at(-1)'),{sessionId:sid,text:expected});
    };
    await send(otherId,'乙会话的独立草稿',1);
    assert.equal((await c.eval("readSaved('draft-recovery-other')")).text,'');
    await select(id);
    await c.eval(`(async()=>{const sid='draft-recovery-test';await ipcRenderer.invoke('native-draft:save',{sessionId:sid,revision:(await readSaved(sid)).revision,text:'另一窗口刚保存'});})()`);
    await type('并发输入');
    await wait("testBox.dataset.draftState==='failed'");
    await send(id,await c.eval('testBox.textContent'),2);
    assert.equal((await c.eval("readSaved('draft-recovery-test')")).text,'另一窗口刚保存');
    console.log('双会话切换、真实点击发送、普通清稿与冲突保留通过（模拟模型回执）');
  } finally { c?.close(); if (hub) await gracefulQuit(hub,{captureDiagnostics:true}); }
  console.log('PASS');
})().catch(e=>{console.error(e.stack,e.logTail||'');process.exitCode=1;});
