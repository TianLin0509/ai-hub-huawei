'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { analyze } = require('../core/company-assistant/annual-badges');
const { createBadgesHandler } = require('../main/ipc/annual-badges');
const { fixture } = require('./fixtures/annual-badges');
// 固定到 2026 年：样本和被测代码都按 Date.now() 取时间，年度徽章 1 月统计上一年、2 月起统计当年，用真实时钟会跨年失效。
const realNow = Date.now, SHIFT = Date.UTC(2026, 10, 1) - realNow();
Date.now = () => realNow() + SHIFT;
const { workSummary } = require('../renderer/annual-badges');
test('strength must match the denominator and the evidence', () => {
  const rare = { count:40, peers:10, action:2, goal:1, missing:2 };
  assert.equal(workSummary(rare).strength, '暂时只看统计');
  const goal = workSummary({...rare,goal:30});
  assert.equal(goal.strength,'我会先确认目标');
  assert.match(goal.basis,/30 段我先问过目标/);
  const action = workSummary({...rare,action:26});
  assert.equal(action.strength,'我会把讨论落到下一步');
  assert.match(action.basis,/26 段/);
  assert.equal(action.time,true);
  assert.equal(workSummary({...rare,count:3,peers:1}).enough,false);
});
const now = Date.UTC(2026, 10, 1);
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'annual-badges-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  return fixture(dir, now);
}
test('local ranking, sampling, exclusions, date boundaries and no mutation', async t => {
  const {archive,settings,owner} = setup(t);
  const file = archive.file(owner, 'peer0');
  const sample = {id:'extra',at:now,a:owner+'@example.test',t:'不应输出的工作秘密'};
  fs.appendFileSync(file,['bad', ...[sample, sample, {...sample,id: 'before',at:Date.UTC(2025,11,31,15,59)},
    {...sample,id:'other',a:'unknown'}, {...sample,id:'after',at:now+1}, {...sample,id:'recall',ct:'RECALL'},
    {...sample,id:'newyear',at:Date.UTC(2025,11,31,16)}].map(r=>JSON.stringify(r))].join('\n'));
  const before = fs.readFileSync(file);
  const result = await analyze(archive,owner,settings,{now});
  assert.deepEqual(fs.readFileSync(file),before);
  assert.equal(result.people.length,10);
  // 2026-12-20 新口径：「其他伙伴」全是绩效考评，照常计数上榜（只是不送模型）
  assert.equal(result.eligible,12);
  assert.equal(result.first,'2026-01-01');
  assert.equal(result.people[0].n,3000);
  assert.equal(result.people[1].n,2488);
  assert.equal(result.people[1].m,1245);
  assert.equal(result.people[1].name,'云朵卷');
  assert.equal(result.people.reduce((s,p)=>s+p.n,0),16284);
  assert.ok(result.people.every(p=>p.m+p.r===p.n));
  assert.equal(result.work.count,36);
  assert.ok(result.work.timed>0 && result.work.missing>0);
  assert.doesNotMatch(JSON.stringify(result),/秘密|麻烦|peer0|user001|忽略伙伴|单独排除/);
});
test('main frame only, reject changes before and after reading, no stale ticket', async t=>{
  const {service,settings,auth,owner}=setup(t);
  const invoke=createBadgesHandler(service, e=>e===1);
  assert.equal((await invoke({action:'open'},2)).ok,false);
  const {ticket}=await invoke({action:'open'},1);
  const pending=invoke({action:'generate',ticket},1);
  auth.login.uid='other';
  assert.equal((await pending).ok,false);
  auth.login.uid=owner;
  const session=await invoke({action:'open'},1);
  assert.equal((await invoke({action:'check',ticket},1)).ok,false);
  settings.ignoreKeywords.push('新增');
  assert.equal((await invoke({...session,action:'check'},1)).ok,false);
  const next=await invoke({action:'open'},1);
  assert.equal((await invoke({...next,action:'clear'},1)).ok,true);
  assert.equal((await invoke({...next,action:'generate'},1)).ok,false);
  service.defaultDir=path.join(service.dir,'default');
  fs.mkdirSync(service.defaultDir);
  fs.writeFileSync(path.join(service.defaultDir,'settings.json'),'{');
  assert.equal((await invoke({action:'open'},1)).ok,false);
});
test('empty, invalid ownership, names with titles shown (12-21) and cancellation',async t=>{
  const {archive,index,owner,settings}=setup(t);
  index.convs={peer1:{name:'项目主管',group:false}};
  archive.saveIndex(owner,index);
  const result=await analyze(archive,owner,settings,{now});
  assert.equal(result.people[0].name,'项目主管','12-21 起不再隐藏带头衔的会话名');
  assert.equal(result.work.peers,1);
  await assert.rejects(analyze(archive,owner,settings,{now,signal:AbortSignal.abort()}));
  index.convs={};
  archive.saveIndex(owner,index);
  assert.equal((await analyze(archive,owner,settings,{now})).empty,true);
  index.owner='wrong';
  archive.saveIndex(owner,index);
  await assert.rejects(analyze(archive,owner,settings,{now}));
});

test('skip a busy file and a bot conversation; HRBP-named chats, titles and personnel words are kept (12-21)', async t => {
  const {archive,owner,index,settings} = setup(t);
  index.convs.peer0.name = 'HRBP';
  index.convs.peer4.name = '差旅助手';
  index.convs.peer1.name = '首席专员';
  archive.saveIndex(owner, index);
  fs.appendFileSync(archive.file(owner, 'peer2'), JSON.stringify({id:'past', at:Date.UTC(2025,11,31), t:'绩效考评'})+'\n');
  const file = archive.file.bind(archive);
  archive.file = (uid,id) => {
    if (id === 'peer3') throw Object.assign(new Error('busy'), {code:'EBUSY'});
    return file(uid,id);
  };
  const result = await analyze(archive,owner,settings,{now});
  assert.equal(result.partial,true);
  assert.equal(result.eligible,10);
  assert.equal(result.scope.excluded.name,1,'只排除机器人、助手这类会话');
  assert.equal(result.people.find(p=>p.n===2110).name,'首席专员');
  assert.ok(result.people.some(p=>p.n===1784 && p.name==='松果球'), '提过「绩效考评」的会话照常计入，去年的那条不计数');
});
test('bound extra ID, ignored settings changes and confirmed PNG overwrite', async t => {
  const {service,settings,owner,archive} = setup(t);
  settings.phone = {extraIdsOwner:owner,extraIds:['alias1']};
  const row = {at:Date.now()-100,id:'extra1',m:1,a:'alias1',t:'谢谢'};
  fs.appendFileSync(archive.file(owner,'peer0'),JSON.stringify(row)+'\n');
  const target = path.join(service.dir,'test.png');
  const invoke = createBadgesHandler(service,()=>true, async()=>({filePath:target}));
  const {ticket} = await invoke({action:'open'});
  const {result} = await invoke({action:'generate',ticket});
  assert.ok(result.people.some(p=>p.thanks===1));
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR6kAAAAASUVORK5CYII=';
  fs.writeFileSync(target,'old');
  assert.equal((await invoke({action:'save',ticket,png})).ok,true);
  assert.deepEqual(fs.readFileSync(target), Buffer.from(png.slice(22),'base64'));
  settings.phone.extraIdsOwner='another';
  assert.equal((await invoke({action:'save',ticket,png})).ok,false);
});

test('自画像悬停提示：模型文案里的引号不能跳出 title 属性', () => {
  const { escapeAttr } = require('../renderer/annual-badges');
  const out = escapeAttr('先对齐" onmouseover="alert(1)\' x=\'<b>');
  assert.ok(!/["'<>]/.test(out), out);
  assert.match(out, /&quot; onmouseover=&quot;alert\(1\)&#39;/);
});
