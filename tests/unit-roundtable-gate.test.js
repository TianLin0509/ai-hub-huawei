'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ClickBudget}=require('../core/click-budget');
const {runGate,allowedGate}=require('../core/web-roundtable/site-gate');
const home='https://gemini.google.com/app';
const url='http://114.114.114.114:9421/proxycontrolwarn/warning.html';
const warning=target=>url+'?ori_url='+encodeURIComponent(Buffer.from(target).toString('base64'));
test('only a known portal for the requested supported site',()=>{
  assert.ok(allowedGate(warning(home),'gemini',home));
  for (const bad of [warning('https://example.test/'),warning('https://gemini.google.com/login'),warning('https://accounts.google.com/'),url.replace('114.114.114.114','example.test'),home,url+'?ori_url=broken'])
    assert.equal(allowedGate(bad,'gemini',home),false,bad);
  assert.equal(allowedGate(url,'glm','https://chatglm.cn/'),false);
});
function fixture(options={}) {
  let clock=0, closed=false, current=url, clicks=0;
  const budget=new ClickBudget({now:()=>clock});
  const state={url,tries:0};
  async function run() {
    await runGate({state,site:'gemini',home,budget,now:()=>clock,wait:async ms=>{clock+=ms;},
      active:()=>!closed&&options.enabled!==false, current:()=>current,
      evaluate:async code=>{
        if (code.includes(',"arm",')) return {x:410,y:237};
        if (code.includes(',"fallback",')) return 'clicked';
        return options.result||'ready';
      },
      dispatchMouse:async ()=>{
        clicks++;
        if (options.close) closed=true;
        if (options.redirect) current=options.redirect;
      }});
  }
  return {run,state,budget,clicks:()=>clicks,clock:()=>clock};
}
test('same visit waits 30 seconds per click, charges each click, never a fourth',async()=>{
  const f=fixture();await f.run();await f.run();
  assert.equal(f.clicks(),3);assert.equal(f.budget.clicks.length,3);assert.ok(f.clock()>=90000);
});
test('closed, disabled, missing listener, duplicate, redirect stop immediately',async()=>{
  for(const [opts,n] of [[{close:true},1],[{enabled:false},0],[{result:'wait'},0],[{result:'reject'},0],[{redirect:home},1]]){
    const f=fixture(opts);await f.run();assert.equal(f.clicks(),n);
    if(opts.result==='wait') assert.equal(f.clock(),12000);
  }
});

test('six gates wait outside the lock for the minute window; the half-hour window hands over to the user',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:10000});
  const budget=new ClickBudget(), clicked=[];
  const states=Array.from({length:6},()=>({url,tries:0}));
  const tasks=states.map(state=>runGate({state,budget,site:'gemini',home,
    active:()=>true,current:()=>url,
    evaluate:async code=>code.includes(',"arm",')?{x:1,y:2}:code.includes(',"fallback",')?'clicked':'ready',
    dispatchMouse:async()=>{clicked.push(Date.now());},
  }));
  const step=async ms=>{t.mock.timers.tick(ms);await new Promise(setImmediate);};
  await step(0);
  for(let i=0;i<10;i++)await step(500);
  assert.equal(clicked.length,6);
  for(let i=0;i<60;i++)await step(500);
  assert.equal(clicked.length,10);
  assert.ok(!budget.tail,'shared queue is free during cooldown');
  for(let i=0;i<130;i++)await step(500);
  assert.equal(clicked.length,15);
  assert.ok(states.every(state=>state.tries>=2));
  // 半小时额度用完：立刻交给用户手动放行，不再等 25 分钟后突然代点。
  await Promise.all(tasks);
  await step(1800000);
  assert.equal(clicked.length,15);
  for(const at of clicked){
    assert.ok(clicked.filter(t=>at>=t&&at-t<60000).length<=10);
    assert.ok(clicked.filter(t=>at>=t&&at-t<1800000).length<=15);
  }
});
test('waiting for shared quota aborts on disable or navigation without arming the button',async()=>{
  for(const stop of ['disabled','left']){
    let time=0,clicks=0,arms=0;
    const budget=new ClickBudget({now:()=>time});
    for(let i=0;i<10;i++)budget.take();
    await runGate({state:{url,tries:0},site:'gemini',home,budget,now:()=>time,
      active:()=>stop!=='disabled'||time===0,current:()=>stop==='left'&&time>0?home:url,
      evaluate:async code=>{if(code.includes(',"arm",'))arms++;return 'ready';},
      wait:async ms=>{time+=ms;},dispatchMouse:async()=>{clicks++;}});
    assert.ok(time>0&&time<=1000);
    assert.deepEqual([arms,clicks],[0,0]);
  }
});
test('the hidden page is prepared before it is measured and restored afterwards; a failed preparation costs nothing',async()=>{
  for(const fail of [false,true]){
    let time=0;const steps=[],budget=new ClickBudget({now:()=>time});
    const run=runGate({state:{url,tries:0},site:'gemini',home,budget,one:true,now:()=>time,wait:async ms=>{time+=ms;},active:()=>true,current:()=>url,
      prepare:async()=>{steps.push('prepare');if(fail)throw Error('page closed');return ()=>steps.push('restore');},
      evaluate:async code=>{if(code.includes(',"arm",')){steps.push('arm');return {x:1,y:2};}return code.includes(',"fallback",')?'clicked':'ready';},
      dispatchMouse:async()=>{steps.push('mouse');}});
    if(fail)await assert.rejects(run,/page closed/);else await run;
    assert.deepEqual(steps,fail?['prepare']:['prepare','arm','mouse','restore']);
    assert.equal(budget.clicks.length,fail?0:1);
  }
});
