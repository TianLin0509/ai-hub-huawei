'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { saveWithMove, registerToolMoveIpc } = require('../main/ipc/tool-move-handlers');
const { describePreview,describeState,mountToolMove } = require('../renderer/tool-move-settings');

const root = 'D:\\AIHub';
test('保存后先收到搬迁锁定状态，取消后不退出设置也能重勾保存',()=>{
  const checkbox={type:'checkbox',disabled:true,checked:false};
  const draft=require('../renderer/settings-changes').createDraft({getElementById:id=>id==='cfg-move-installed-tools'?checkbox:null});
  draft.start(null);
  assert.equal(draft.update(),0);
  checkbox.disabled=false;
  checkbox.checked=true;
  assert.equal(draft.update(),1);
  assert.equal(draft.changed.get('cfg-move-installed-tools'),true);
  assert.deepEqual(draft.patch({}),{});
});

test('同一数据目录只允许一个进程持有搬迁锁，任务失败也能释放',async()=>{
  const {moveGuard}=require('../main/ipc/tool-move-handlers');
  const key=require('node:path').join(require('node:os').tmpdir(),'test-move-lock-'+process.pid);
  const a=moveGuard(key,()=>[]),b=moveGuard(key,()=>[]);
  await a.exclusive(async()=>{
    await assert.rejects(b.exclusive(()=>assert.fail('不能并发进入')),/另一个窗口/);
  });
  await assert.rejects(a.exclusive(()=>{throw Error('模拟中断');}),/模拟中断/);
  assert.equal(await b.exclusive(()=>12),12);
});

test('工具试启动复用各组件安装时的 Node 选择逻辑',t=>{
  const {nodeForTool}=require('../main/ipc/tool-move-handlers');
  for (const [id,name] of [['pi','pi-cli-profile'],['qwen','qwen-acp-profile'],['zcode','zcode-acp-profile']]) {
    const profile=require('../core/'+name);
    t.mock.method(profile,'nodeFor',env=>env.tag+id);
    assert.equal(nodeForTool(id,{tag:'managed-'}),'managed-'+id);
  }
});
const move = {token:'test',retryBusy:true};
const request = { workFileRoot:root, moveInstalledTools:move };
const details = { token:'test', freeBytes:120e6+320*1048576, reserveBytes:320*1048576, now:{bytes:110e6,seconds:42},all:{bytes:150e6,seconds:64},
  tools:[{name:'Node',bytes:110e6,busy:false},{name:'Git',busy:true,sessions:['周报'],programs:[]}],skipped:[] };

test('普通保存同步返回，单次保存先确认搬迁，再保存配置，最后提交计划和启动', async () => {
  const calls = [];
  const save = value => {calls.push(['save',value]); return {success:true};};
  assert.deepEqual(saveWithMove(null,{},save),{success:true});
  calls.length=0;
  const service = {confirm: async (opt,dir) => {calls.push(['confirm',opt,dir]);return ()=>calls.push('schedule');},
    start:()=>calls.push('start')};
  const result=await saveWithMove(service,request,save);
  assert.equal(result.moveScheduled,true);
  assert.deepEqual(calls,[['confirm',move,root],['save',{workFileRoot:root}],'schedule','start']);
});

test('配置保存失败不触发搬迁，计划写入失败给出部分成功的准确反馈',async () => {
  const service={confirm:async()=>()=>{throw Error('磁盘已满');},start:()=>assert.fail('不应启动')};
  assert.deepEqual(await saveWithMove(service,request,()=>({success:false})),{success:false});
  const result=await saveWithMove(service,request,()=>({success:true}));
  assert.equal(result.success,true);
  assert.match(result.moveError,/设置已保存.*磁盘已满/);
  assert.equal((await saveWithMove(null,request,()=>assert.fail('不应保存'))).success,false);
});

test('启动未放行前不得续搬，多开只允许取消无人执行的计划，不夺取其他实例的锁',async t=>{
  let ready,handler,ran=0,cancelled=0;
  const api=registerToolMoveIpc({handle:(_,fn)=>{handler=fn;}},{
    dataDir:require('node:os').tmpdir(),installer:{},log:{warn:()=>{}},
    afterStartupProceed:fn=>{ready=fn;}, otherInstances:()=>[{pid:998}],
    makePlan:()=>({status:()=>({state:'pending',tools:[]}),run:()=>ran++,cancel:()=>cancelled++}),
    makePreview:()=>({cancel(){}})
  });
  await new Promise(r=>setImmediate(r));
  assert.equal(ran,0);
  assert.equal(typeof ready,'function');
  await ready();
  assert.equal(ran,0);
  assert.match((await handler(null,'status')).value.problem,/其他|另一个/);
  const guard=require('../main/ipc/tool-move-handlers').moveGuard(require('node:os').tmpdir(),()=>[]);
  await guard.exclusive(async()=>{
    assert.equal((await handler(null,'cancel')).ok,false);
    assert.equal(cancelled,0);
  });
  assert.equal((await handler(null,'cancel')).ok,true);
  assert.equal(cancelled,1);
});

test('启动检查不阻塞界面，重复恢复不重复执行，错误回到原操作处', async () => {
  let handle, reject, runs=0;
  const api=registerToolMoveIpc({handle:(ch,fn)=>{assert.equal(ch,'tools:move');handle=fn;}},{
    installer:{}, log:{warn:()=>{}},
    afterStartupProceed:fn=>fn(),guard:{exclusive:fn=>fn()},
    makePlan:()=>({run:()=>{runs++;return new Promise((_,r)=>{reject=r;});},status:()=>({state:'pending',tools:[]}),cancel:()=>true}),
    makePreview:()=>({cancel:()=>{}}),
  });
  await new Promise(resolve=>setImmediate(resolve));
  api.start();
  assert.equal((await handle(null,'status')).value.active,true);
  assert.equal(runs,1);
  reject(Error('安装未结束'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.match((await handle(null,'status')).value.problem,/安装未结束/);
  assert.equal((await handle(null,'constructor')).ok,false);
  assert.equal((await handle(null,'cancel')).ok,true);
});

test('预览展示占用者、耗时、容量缺口，状态明确哪些只是延后',()=>{
  assert.match(describePreview(details,false),/约 40 秒.*\n.*空间充足.*\n.*Node.*\n.*暂不搬 Git.*周报/);
  assert.match(describePreview(details,true),/约 1 分钟.*\n.*还差.*\n.*Node.*\n.*下次启动再搬 Git/);
  assert.match(describeState({state:'pending',tools:[{name:'Git',phase:'deferred'}]},false),/Git.*下次启动/);
});

test('真实 Node 跨盘样本不把短任务一律显示为一分钟',()=>{
  // 68 个文件，复制、校验、试跑和回收实测约 20 秒。
  const now = {bytes:91725065,seconds:8};
  assert.match(describePreview({...details,now},false),/可搬 88 MB，预计约 20 秒/);
  for (const [seconds,shown] of [[55,'1 分钟'],[60,'1 分钟'],[90,'2 分钟']]) {
    assert.ok(describePreview({...details,now:{...now,seconds}},false).includes('预计约 '+shown+'。'));
  }
});

test('工作目录改变后不沿用旧盘预览，已选但未核对时不能提交',async ()=>{
  const fields=new Map();
  const doc={getElementById(id){
    if(!fields.has(id))fields.set(id,{value:'',checked:false,options:[],events:{},
      addEventListener(k,fn){this.events[k]=fn;},replaceChildren(){this.options=[];},appendChild(opt){this.options.push(opt);}});
    return fields.get(id);
  },createElement:()=>({})};
  const ipc={invoke:async(_,action)=>({ok:true,value:({status:{available:true},drives:[{drive:'D:\\',freeBytes:120e6}],preview:details})[action]})};
  const ui=mountToolMove(doc,ipc,()=>{});
  ui.reset();
  await ui.open();
  const input=fields.get('cfg-work-file-root'),tick=fields.get('cfg-move-installed-tools');
  input.value=root;
  tick.checked=true;tick.events.change();
  assert.throws(()=>ui.request(),/完成工具搬迁检查/);
  await new Promise(resolve=>setTimeout(resolve,380));
  assert.deepEqual(ui.request(),{token:'test',retryBusy:false});
  fields.get('cfg-move-defer').checked=true;
  assert.throws(()=>ui.request(),/空间不足/);
  input.value='E:\\next';
  assert.throws(()=>ui.request(),/完成工具搬迁检查/);
  ui.close();
});
