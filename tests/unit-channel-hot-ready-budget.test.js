'use strict';
// Hot handoff keeps its total deadline without timing out an already-ready TUI.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {ChannelController}=require('../core/channel/handoff-controller');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function fixture(delay){
  const c=new ChannelController({dataDir:fs.mkdtempSync(path.join(os.tmpdir(),'hot-observe-')),host:{},logger:{warn(){}}});
  const events=[];c._diag=(_st,event,detail)=>events.push({event,...detail});
  const ctx={screenText:()=>'',writeRaw:()=>{throw Error('unexpected startup key');}};
  const st={sessionId:'hot-observe',kind:'codeagent',epoch:1,adapter:{prelude:()=>null,ready:async()=>sleep(delay)}};
  c.states.set(st.sessionId,st);return{c,st,ctx,events};
}
test('ready before the hot deadline is not failed just to finish optional observation',async t=>{
  const {c,st,ctx,events}=fixture(1600),deadline=Date.now()+2000;
  const pending=c._readyWithPrelude(st,ctx,'pty-attached',5000,'not ready',{deadline});
  t.after(()=>pending);
  await assert.doesNotReject(c._budgeted(st,deadline,2000)(pending,5000,'not ready'));
  // 判据看事件而不是墙钟：就绪后的补充观察被总时限截短（完整观察是 2 秒），而不是因此判失败。
  const observed=events.find(e=>e.event==='prelude-observed');
  assert.ok(observed&&observed.ms<2000,'observation must be cut at the deadline');
  assert.equal(ctx.preludeManaged,undefined);
  let lateKeys=0;
  ctx.screenText=()=> 'late lock';ctx.writeRaw=()=>{lateKeys++;};
  st.adapter.prelude=()=>({id:'late-lock',keys:'r'});
  await sleep(350);
  assert.equal(lateKeys,0,'no startup key watcher remains after handoff completes');
});
test('with enough budget the full two-second late-overlay observation stays',async()=>{
  const {c,st,ctx,events}=fixture(50),deadline=Date.now()+5000;
  await c._readyWithPrelude(st,ctx,'pty-attached',5000,'not ready',{deadline});
  const observed=events.find(e=>e.event==='prelude-observed');
  assert.ok(observed&&observed.ms>=1990,'full late-overlay observation window kept');
  assert.equal(ctx.preludeManaged,undefined);
});
test('the actual readiness wait still times out; the readiness predicate is not relaxed',async()=>{
  const {c,st,ctx}=fixture(1200),deadline=Date.now()+800;
  const pending=c._readyWithPrelude(st,ctx,'pty-attached',800,'not ready',{deadline});
  await assert.rejects(c._budgeted(st,deadline,800)(pending,5000,'not ready'),e=>['TIMEOUT','HANDOFF_TIMEOUT'].includes(e.code));
  await pending.catch(()=>{});
  assert.equal(ctx.preludeManaged,undefined);
});
test('the hot-attach path passes its total deadline and retains its live structured writer',async t=>{
  const {c,st:old,ctx,events}=fixture(1600);
  let stopped=0;
  Object.assign(old.adapter,{hotAttach:true,nativeId:()=> 'probe-native',startPty:async()=>{},stopPty:async()=>{stopped++;},remoteTurnActive:()=>false});
  ctx.info={kind:'codeagent'};
  c.states.clear();c.registry={adapterFor:()=>old.adapter};c.host={context:()=>ctx};c.budgets.hot=2000;
  c.register('hot-attach',{kind:'codeagent',channel:'structured',key:'probe-native'});
  t.after(()=>c.unregister('hot-attach'));
  const result=await c._hotAttach(c.states.get('hot-attach'),'test');
  assert.equal(result.ok,true,result.error);
  assert.equal(result.channel,'pty-attached');
  assert.equal(stopped,0,'already-ready TUI must not be destroyed');
  assert.ok(events.some(e=>e.event==='terminal-ready'));
  assert.ok(events.some(e=>e.event==='prelude-observed'&&e.ms<2000));
  const phases=events.filter(e=>['hot-started','hot-launch-returned','terminal-ready','prelude-observed'].includes(e.event));
  assert.deepEqual(phases.map(e=>e.event),['hot-started','hot-launch-returned','terminal-ready','prelude-observed']);
  assert.ok(phases[1].elapsedMs<=phases[2].elapsedMs&&phases[2].elapsedMs<=phases[3].elapsedMs);
});
