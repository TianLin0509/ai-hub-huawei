'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('Codex WS probes an unchanged binary once, rechecks upgrades and retries failures and wrappers', async t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'speed-codex-'));
  const command = path.join(root,'codex.exe');
  fs.writeFileSync(command,'A');
  t.after(() => {fs.unlinkSync(command);fs.rmdirSync(root);});
  let count = 0;
  const replies = [new Error('probe failed'),'not a version','codex-cli 0.171.1','codex-cli 0.172.2'];
  t.mock.method(require('node:child_process'),'execFile',(file,args,opts,done)=>{
    assert.equal(file,command);
    assert.equal(args.at(-1),'--version');
    assert.equal(opts.windowsHide,true);
    const reply = replies[count++] || 'codex-cli 0.174.0';
    setTimeout(()=>reply instanceof Error ? done(reply) : done(null,reply),15);
  });
  const modulePath = require.resolve('../main/codex-app-server-client');
  const original = require.cache[modulePath];
  delete require.cache[modulePath];
  t.after(()=>{if(original)require.cache[modulePath]=original;else delete require.cache[modulePath];});
  const {CodexAppServerClient} = require(modulePath);
  async function launch(home,args=[]) {
    const client = new CodexAppServerClient({transport:'ws',launch:{command,args,env:{CODEX_HOME:home}}});
    client.startTransport = async (_,env,ws)=>({home:env.CODEX_HOME,ws});
    return {...await client.start(),version:client.codexVersion};
  }
  assert.equal((await launch('A')).ws,false);
  assert.equal((await launch('B')).ws,false);
  const hot = await Promise.all([launch('A'),launch('B')]);
  assert.deepEqual(hot,[{home:'A',ws:true,version:'codex-cli 0.171.1'},{home:'B',ws:true,version:'codex-cli 0.171.1'}]);
  assert.equal((await launch('C')).ws,true);
  assert.equal(count,3);
  fs.appendFileSync(command,'upgrade');
  assert.equal((await launch('C')).version,'codex-cli 0.172.2');
  await launch('C',['wrapper']);await launch('C',['wrapper']);
  assert.equal(count,6);
});

test('Codex native tail and head match complete reads with live, empty and multi-input turns',()=>{
  const {CodexNativeSession} = require('../core/codex-native-session');
  const s = new CodexNativeSession({id:'isolated'});
  s.threadId = 'thread';
  const user = id=>({id,type:'userMessage',content:[{type:'text',text:'问题'+id}]});
  for (let i=0;i<120;i++) {
    const turn = {id:'t'+i,status:'completed',items:[user('u'+i),user('steer'+i),
      {id:'tool'+i,type:'commandExecution',aggregatedOutput:'output'+i,status:'completed'},
      {id:'a'+i,type:'agentMessage',text:'答案'+i}]};
    if (i<14 || i>94) Object.assign(turn,{status:'inProgress',items:[]});
    s.history.set(turn.id,turn);
  }
  s.runtime.turnId = 't119';
  s.items.set('live',{id:'live',type:'agentMessage',text:'正在输出'});
  for(const toolPreviews of [true,false]){
    const full = s.readTranscript({limit:Infinity,toolPreviews});
    for(const limit of [0,1,3,19,50,122,500]){
      assert.deepEqual(s.readTranscript({limit,toolPreviews}),full.slice(-limit));
      assert.deepEqual(s.readTranscript({limit,toolPreviews,fromTail:false}),full.slice(0,limit));
    }
    assert.deepEqual(s.readTranscript({toolPreviews}),full.slice(-50));
    assert.deepEqual(s.readTranscript({toolPreviews,latestTurn:true}),full.slice(-1));
  }
  assert.equal(s.readToolResult({threadId:'thread',turnId:'t18',itemId:'tool18'}),'output18');
  s.items.get('live').text='继续';
  assert.equal(s.readTranscript({limit:1})[0].text,'继续');
  Object.defineProperty(s.history.get('t0'),'items',{get(){throw Error('tail touched old turn');}});
  assert.equal(s.readTranscript({limit:50}).length,50);
});
