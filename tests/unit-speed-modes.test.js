'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { HubMemoryService } = require('../core/hub-memory-service');
const { COMPACTION_MIN_PEAK } = require('../core/context-compaction');
const { normalizeLaunchDefaults } = require('../core/launch-defaults');
const { composerModeFor } = require('../core/task-mode');
const { createTaskModeSelection } = require('../renderer/launch-task-mode');

function fixture(t, kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-mode-speed-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const session = { id:'test', kind, taskMode:'standard', acpSid:'s1', contextUsed:3000 };
  const rules = { version:'v1', label:'local', content:'WORKSPACE_A' };
  const service = new HubMemoryService({ dataDir:dir, homeDir:dir,
    sessionManager:{ getSession:()=>session }, hubRules:{ injection:()=>rules } });
  const run = (clientSubmissionId, text='hello', confirm=true) =>
    service.withHubRules(session.id,text,kind,{clientSubmissionId},async wire=>{
      if (confirm) service.confirmSend({sessionId:session.id,text:wire});
      return wire;
    });
  return {session,rules,run,dir};
}
for (const kind of [...require('../core/acp-cli-families').kinds(), 'hermes']) {
  test(kind+' 切档只更新偏好，规则换版及原生会话变化后必须重发',async t=>{
    const modes=createTaskModeSelection({recent:[{kind}]});
    assert.equal(modes.current(kind),'');
    assert.ok(modes.pick(kind,'standard'));
    assert.equal(normalizeLaunchDefaults(kind,{taskMode:modes.current(kind)}).taskMode,'standard');
    const {session,rules,run}=fixture(t,kind+'-resume');
    assert.equal(composerModeFor(session),'standard');
    const original=await run('first');
    assert.match(original,/WORKSPACE_A[\s\S]+标准模式/);
    session.taskMode='lean';
    const next=await run('switch');
    assert.doesNotMatch(next,/WORKSPACE_A/);
    assert.match(next,/用户要求[\s\S]+精简模式/);
    assert.equal(await run('switch'),next);
    assert.equal(await run('same'),'hello');
    rules.version='v2';rules.content='WORKSPACE_B';
    assert.match(await run('changed'),/WORKSPACE_B[\s\S]+精简模式/);
    session.acpSid='s2';
    await assert.rejects(run('changed'),/原生会话/);
    assert.match(await run('other'),/WORKSPACE_B[\s\S]+精简模式/);
    session.nativeRuntime={epoch:1};
    assert.match(await run('epoch'),/WORKSPACE_B/);
    assert.equal(await run('command','/help'),'/help');
  });
}
test('切档保留峰值，精确到半数边界，压缩后补发完整规则',async t=>{
  const {session,run,dir}=fixture(t,'codeagent');
  await run('one');
  const context=path.join(dir,'memory','context');
  const file=path.join(context,fs.readdirSync(context)[0]);
  const receipt=()=>JSON.parse(fs.readFileSync(file,'utf8'))[0];
  session.contextUsed=COMPACTION_MIN_PEAK-1;
  assert.equal(await run('two'),'hello');
  assert.ok(!receipt().peakContext);
  session.contextUsed=COMPACTION_MIN_PEAK;
  await run('three');
  assert.equal(receipt().peakContext,COMPACTION_MIN_PEAK);
  session.contextUsed/=2;session.taskMode='lean';
  assert.doesNotMatch(await run('four'),/WORKSPACE_A/);
  assert.equal(receipt().peakContext,COMPACTION_MIN_PEAK);
  session.contextUsed--;
  assert.match(await run('five'),/WORKSPACE_A[\s\S]+精简模式/);
  assert.equal(await run('six'),'hello');
});
test('未确认不去重，系统提示覆盖的规则不重复附送',async t=>{
  const {session,rules,run}=fixture(t,'claude');
  await run('start','hello',false);session.taskMode='lean';
  assert.match(await run('lost'),/WORKSPACE_A/);
  session.hubRulesSystem={version:rules.version};
  assert.doesNotMatch(await run('system'),/WORKSPACE_A/);
  rules.version='other';rules.content='CHANGED';
  assert.match(await run('moved'),/CHANGED/);
});
test('升级时只补新外壳的旧偏好，后续一次性选档不改变默认',()=>{
  const entries=new Map([['hub.launch.legacyTaskKinds.v1','["codex"]']]);
  const storage={getItem:k=>entries.get(k),setItem:(k,v)=>entries.set(k,v)};
  const old=createTaskModeSelection({ storage, lastTuning:{claude:{},hermes:{}},recent:[{kind:'kimi'}] });
  assert.equal(old.initial('codex'),'');
  assert.equal(old.initial('claude'),'lean');
  assert.equal(old.initial('hermes'),'');
  assert.equal(old.initial('kimi'),'');
  assert.equal(old.pick('kimi','lean'),true);
  const again=createTaskModeSelection({storage,recent:[{kind:'kimi',taskMode:'lean'}]});
  assert.equal(again.initial('kimi'),'');
  assert.equal(again.initial('pi'),'lean');
});

test('未知用量时切档补齐规则，同档下一条仍然去重',async t=>{
  const {session,run}=fixture(t,'kimi');
  await run('first');
  for(const [i,value] of [null,0,undefined,NaN].entries()){
    session.contextUsed=value;
    session.taskMode=i%2?'standard':'lean';
    assert.match(await run('change'+i),/WORKSPACE_A/);
    assert.equal(await run('same'+i),'hello');
  }
});
