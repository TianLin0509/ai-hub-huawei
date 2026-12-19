'use strict';
// 复现分身模型设置的实际等待顺序。执行渲染层原函数，简报是否返回由测试独立控制。
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname,'..','renderer','company-assistant-page.js'),'utf8');
const body = ['fromPet','open','startData','generateBrief'].map(name=>{
  const i=src.indexOf('  async function '+name+'('), j=src.indexOf('\n  }',i);
  assert.ok(i!==-1 && j>i,name);
  return src.slice(i,j+4);
}).join('\n');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function boot({on=true,ready=true,existing=false}={}){
  const seen=[], empty=()=>{};
  let leave, fail;
  const pending=new Promise((resolve,reject)=>{leave=()=>resolve({brief:{by:'rules'}});fail=()=>reject(new Error('消息读取失败'));});
  const cx={ page:{hidden:true}, document:{body:{classList:{add:empty}}}, window:{addEventListener:empty,__optionalFeatures:{get:()=>({on:false})}},
    gate:{check:async()=>on,isOn:()=>on,peek:()=>seen.push('peek')}, data:{brief:existing?{}:null}, timer:null,tick:null,briefRunning:false,
    build:empty,closeOtherPanels:empty,nav:()=>null,place:empty,onResize:empty,reportView:empty,
    codeagentPref:{refresh:async()=>{}},ipcRenderer:{},setInterval:empty,clearInterval:empty,tickElapsed:empty,
    load:async()=>{seen.push('status');},connectionState:()=>({kind:ready?'online':'login'}),render:empty,
    showMessage:msg=>seen.push(msg),openSettings:tab=>seen.push(tab),
    call:(op,payload)=>{assert.equal(op,'brief-now');assert.equal(payload.auto,true);seen.push('brief');return pending;}
  };
  vm.runInNewContext(body,cx);
  return {cx,seen,leave,fail};
}
test('分身点模型设置、桌宠点形象，在简报仍在等时打开，慢失败也不会重复打开',async()=>{
  for(const settingsTab of ['model','pet']){
    const {cx,seen,fail}=boot();
    const task=cx.fromPet({settingsTab});
    await tick();
    const before=seen.slice();
    fail();await task;await tick();
    assert.deepEqual(before,['status','brief',settingsTab]);
    assert.equal(seen.filter(x=>x===settingsTab).length,1);
    assert.equal(cx.briefRunning,false);
    assert.match(seen.at(-1),/消息读取失败/);
  }
});
test('进入模型设置后同一份简报正常完成，仍只生成一次',async()=>{
  const {cx,seen,leave}=boot();
  const task=cx.fromPet({settingsTab:'model'});await tick();
  const before=seen.slice();
  leave();await task;await tick();
  assert.deepEqual(before,['status','brief','model']);
  assert.equal(cx.data.brief.by,'rules');
  assert.deepEqual(seen,before);
});
test('没有打开助理时仅揭开设置，未连接或已生成时均不新增简报',async()=>{
  for(const spec of [{on:false},{ready:false},{existing:true}]){
    const {cx,seen}=boot(spec);
    await cx.fromPet({settingsTab:'model'});
    assert.deepEqual(seen,spec.on===false?['peek','status','model']:['status','model']);
  }
});
test('常规打开保留等简报完成的顺序',async()=>{
  const {cx,seen,leave}=boot();
  const task=cx.open().then(()=>seen.push('ready'));await tick();
  assert.deepEqual(seen,['status','brief']);
  leave();await task;
  assert.deepEqual(seen,['status','brief','ready']);
});

// 使用真实的状态加载和连接判定。初次状态、后续变化与用户动作独立可控。
function cold(){
  const env=boot(),{cx,seen}=env;
  const i=src.indexOf('  async function load()'), j=src.indexOf('\n  // 门户读取中',i);
  assert.ok(i>0&&j>i);
  const ci=src.indexOf('  function close()'), cj=src.indexOf('\n  }',ci);
  const empty=()=>{};
  Object.assign(cx,{initialBrief:null,connectionState:require('../renderer/company-assistant-connection').connectionState,
    loadW3:async()=>{},syncW3Ticker:empty,pageInUse:()=>!cx.page.hidden&&!cx.document.hidden&&cx.gate.isOn(),
    badges:null,w3Ticker:null,phoneTimer:null});
  cx.document.body.classList.remove=empty;cx.document.getElementById=empty;cx.window.removeEventListener=empty;
  cx.document.visibilityState='visible';
  vm.runInNewContext(src.slice(i,j)+'\n'+src.slice(ci,cj+4),cx);
  let snapshot;
  const set=(state,extra={})=>{snapshot={cliFound:true,brief:null,auth:{state,login:{ok:state==='online'}},...extra};};
  set('unknown');
  const sends=[];
  cx.call=async(op,payload)=>{
    if(op==='status')return snapshot;
    assert.equal(op,'brief-now');sends.push(payload?.auto===true?'auto':'manual');
    return { ...snapshot,brief:{by:'list'} };
  };
  return {cx,set,sends,seen};
}
test('刚进入时登录未知，变为已连接就补一份，后续 50 次刷新不重复',async()=>{
  const {cx,set,sends}=cold();
  await cx.open();await cx.load();assert.deepEqual(sends,[]);
  set('online');await Promise.all([cx.load(),cx.load()]);await tick();
  for(let n=0;n<50;n++)await cx.load();
  assert.deepEqual(sends,['auto']);
});
test('分身设置先打开，稍后登录才就绪也只生成一份，失败不自动重试',async()=>{
  const {cx,set,sends,seen}=cold();
  await cx.fromPet({settingsTab:'model'});assert.deepEqual(seen,['model']);
  const call=cx.call;cx.call=async(op,payload)=>{if(op==='brief-now'){await call(op,payload);throw Error('查询失败');}return call(op,payload);};
  set('online');await cx.load();await tick();await cx.load();await tick();
  assert.deepEqual(sends,['auto']);assert.match(seen.at(-1),/查询失败/);
  assert.equal(cx.briefRunning,false);
});
test('关页、停用、账号不一致、已有简报、无 CLI、需扫码或未确认登录均不补发',async()=>{
  for(const kind of ['close','disable','account-mismatch','cached','no-cli','needs-scan','invalid']){
    const {cx,set,sends}=cold();
    await cx.open();
    if(kind==='close')cx.close();
    else if(kind==='disable')cx.gate.isOn=()=>false;
    else if(kind==='cached')set('online',{brief:{by:'list'}});
    else if(kind==='no-cli')set('unknown',{cliFound:false});
    else if(kind==='invalid')set('online',{auth:{state:'online',login:{ok:false}}});
    else set(kind);
    await cx.load();set('online');await cx.load();await tick();
    assert.deepEqual(sends,[],kind);
  }
});
test('最小化时不补发，恢复可见后再补一次',async()=>{
  const {cx,set,sends}=cold();
  await cx.open();cx.document.hidden=true;
  set('online');await cx.load();assert.deepEqual(sends,[]);
  cx.document.hidden=false;await cx.load();await tick();
  assert.deepEqual(sends,['auto']);
});
test('用户已手动生成则不再补，首次已经在线也只生成一次',async()=>{
  for(const how of ['manual','auto']){
    const {cx,set,sends}=cold();
    if(how==='auto')set('online');
    await cx.open();if(how==='manual')await cx.generateBrief();
    set('online');await cx.load();await tick();
    assert.deepEqual(sends,[how]);
  }
});
test('首次状态迟到，此时已关页，不在后台启动简报',async()=>{
  const {cx,set,sends}=cold();
  let done;
  const call=cx.call;
  cx.call=(op,arg)=>op==='status'?new Promise(resolve=>{done=async()=>resolve(await call(op,arg));}):call(op,arg);
  const opening=cx.open();await tick();cx.close();set('online');await done();await opening;
  assert.deepEqual(sends,[]);
});
