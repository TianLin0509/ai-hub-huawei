'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PlanBridge}=require('../core/dsh-plan-bridge');
const {validateElicitation}=require('../core/acp-elicitation');

const questions=[
  {id:'choice',question:'格式',options:[{label:'CSV'},{label:'TXT'}]},
  {id:'fields',question:'列',multiSelect:true,options:[{label:'A, B'},{label:'C'}]},
  {id:'note',question:'备注'}
];
async function setup(userQuestions) {
  const {install}=await import('../core/dsh-plan-plugin.mjs');
  const member=new EventEmitter(), proc=new EventEmitter(), channel=new EventEmitter();
  const members=new Map([['s',member]]), controller=new AbortController();
  proc.connected=channel.connected=true;
  const bridge=new PlanBridge({members},proc), hooks={};
  proc.send=(data,cb)=>{channel.emit('message',data);cb();};
  channel.send=(data,cb)=>{proc.emit('message',data);cb();};
  install({on:(key,fn)=>hooks[key]=fn,effect(){},inject:([name],fn)=>{
    if(name==='userQuestions' && userQuestions) fn({userQuestions,effect(){}});
  }},channel);
  const events=[];
  member.on('request',e=>events.push(e));
  member.on('dsh-plan-cancelled',id=>events.push(id));
  const ask=(origin='user',wait)=>hooks['user-questions/request']({
    questions,wait,signal:controller.signal,agent:{session:{id:'s',header:{origin}}}
  },()=>null);
  return {member,proc,channel,bridge,controller,events,ask,members};
}
test('DSH forwards ordinary questions once, including multi-select labels containing commas and free text',async()=>{
  const {ask,events,bridge,member}=await setup();
  assert.equal(ask('subagent'),null);
  const waiting=ask();
  assert.equal(events.length,1);
  const {id,params}=events[0];
  assert.deepEqual(params.dshQuestions,questions);
  const answer={action:'accept',content:{s0:['TXT'],s1:['A, B','C'],t2:'原样返回'}};
  const valid=c=>validateElicitation(c,params.requestedSchema);
  assert.throws(()=>valid({action:'accept',content:{s0:['CSV','TXT']}}));
  await assert.rejects(bridge.respond(new EventEmitter(),id,valid(answer)));
  await bridge.respond(member,id,valid(answer));
  await assert.rejects(bridge.respond(member,id,answer));
  assert.deepEqual((await waiting).answers,[{id:'choice',selected:['TXT']},{id:'fields',selected:['A, B','C']},{id:'note',selected:[],custom:'原样返回'}]);
});
for(const mode of ['cancel','stop','disconnect','close']){
  test('DSH question ends without replay on '+mode,{timeout:5000},async()=>{
    const {ask,events,bridge,member,controller,proc,channel}=await setup();
    const waiting=ask();
    assert.equal(events.length,1);
    const {id}=events[0];
    const ended=assert.rejects(waiting,/取消|超时/);
    if(mode==='stop')controller.abort();
    if(mode==='close')bridge.cancel(member);
    if(mode==='cancel')await bridge.respond(member,id,{action:'cancel'});
    if(mode==='disconnect'){
      // A closed IPC pipe notifies both the parent and the child process.
      proc.connected=channel.connected=false;
      proc.emit('disconnect');
      channel.emit('disconnect');
    }
    await ended;
    assert.equal(bridge.pending.size,0);
    if(mode!=='cancel')assert.equal(events[1],id);
    await assert.rejects(bridge.respond(member,id,{action:'accept'}));
  });
}

test('DSH 子进程从自己的安装目录加载提问插件，旧版缺插件时仍可启动',async t=>{
  const {loadQuestions}=await import('../core/dsh-plan-plugin.mjs');
  const fs=require('node:fs'), path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'dsh-ask-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const entry=path.join(dir,'bin.js');
  assert.equal(await loadQuestions(entry),undefined);
  const folder=path.join(dir,'node_modules','@deepseek-ai','dsh-tool-ask-user');
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'index.js'),'exports.apply=()=>42;');
  assert.equal((await loadQuestions(entry)).apply(),42);
});

test('DSH 用户走开六分钟后还能回答同一问题',async t=>{
  const {ask,events,bridge,member}=await setup();
  t.mock.timers.enable({apis:['setTimeout']});
  const waiting=ask();
  waiting.catch(()=>{});
  t.mock.timers.tick(361000);
  assert.equal(bridge.pending.size,1,'等待六分钟后原问题仍应有效');
  await bridge.respond(member,events[0].id,{action:'accept',content:{s0:['CSV'],s1:['C'],t2:'回来继续'}});
  assert.equal((await waiting).answers[2].custom,'回来继续');
});

for (const mode of ['answer','stop']) test('DSH 模型指定限时时，表单持有原生等待直到 '+mode,async()=>{
  let released=false,attached=false;
  const {ask,events,bridge,member,controller}=await setup({
    async *attachWait(agent,id,signal) {
      assert.equal(agent.session.id,'s');
      assert.equal(id,'q1');
      attached=true;
      signal.addEventListener('abort',()=>{released=true;},{once:true});
      yield {remainingMs:1};
      if(!signal.aborted)await new Promise(r=>signal.addEventListener('abort',r,{once:true}));
    }
  });
  const waiting=ask('user',{timed:true,callId:'q1'});
  await new Promise(r=>setImmediate(r));
  assert.ok(attached && !released);
  if(mode==='answer'){
    await bridge.respond(member,events[0].id,{action:'accept',content:{s0:['CSV'],s1:['C'],t2:'已确认'}});
    assert.equal((await waiting).answers[2].custom,'已确认');
  } else {
    controller.abort();
    await assert.rejects(waiting,/取消/);
  }
  assert.ok(released);
  assert.equal(bridge.pending.size,0);
});

test('英文界面：提问表单的多选提示、自填提示和空答提醒都有英文，问题原文不翻', t => {
  const i18n = require('../core/i18n');
  const { createCodexNativeControls } = require('../renderer/codex-native-controls');
  class El {
    constructor(tag) { Object.assign(this, { tag, children: [], dataset: {}, attrs: {}, on: {}, style: {}, value: '', _t: '', classList: { toggle() {}, add() {}, remove() {}, contains: () => false } }); }
    setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
    append(...c) { for (const x of c) { const e = typeof x === 'string' ? Object.assign(new El('#text'), { _t: x }) : x; e.parent = this; this.children.push(e); } }
    prepend(x) { x.parent = this; this.children.unshift(x); }
    insertBefore(x) { this.append(x); } replaceChildren(...c) { this.children = []; this.append(...c); }
    addEventListener(k, fn) { this.on[k] = fn; } removeEventListener() {} focus() {} remove() {}
    get all() { return this.children.flatMap(c => [c, ...c.all]); }
    querySelectorAll(s) { return this.all.filter(e => s.split(',').includes(e.tag)); } querySelector(s) { return this.querySelectorAll(s)[0] || null; }
    get childElementCount() { return this.children.length; } get lastElementChild() { return this.children.at(-1); }
    set textContent(v) { this._t = String(v); this.children = []; } get textContent() { return this._t + this.children.map(c => c.textContent).join(''); }
  }
  const before = i18n.getLanguage();
  t.after(() => i18n.setLanguage(before));
  i18n.setLanguage('en');
  const controls = createCodexNativeControls({ sessionId: 'en1', document: { createElement: tag => new El(tag), activeElement: null }, invoke: async () => ({ ok: true }) });
  controls.update({ runtimeBackend: 'acp', nativeRuntime: { connection: 'connected', state: 'waiting', epoch: 1, requests: [{ id: 'dsh-plan:en', method: 'elicitation/create',
    params: { dshQuestions: [{ question: '导出哪些列？', multiSelect: true, options: [{ label: '甲' }] }] } }] } });
  const label = controls.element.querySelector('label');
  assert.ok(label.textContent.startsWith('导出哪些列？'), '问题原文保持不变');
  assert.doesNotMatch(label.textContent.replace('导出哪些列？', ''), /[㐀-鿿]/);
  assert.match(label.textContent, /select all that apply/);
  assert.doesNotMatch(controls.element.querySelector('textarea').placeholder, /[㐀-鿿]/);
  for (const text of ['DSH 需要你的回答', '请选择选项或自己填写回答', '提交回答']) assert.doesNotMatch(i18n.t(text), /[㐀-鿿]/, text);
  controls.dispose?.();
});
