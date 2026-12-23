'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { taskRules, modeFor, normalizeTaskMode } = require('../core/task-mode');
const { CodeAgentServeClient } = require('../core/codeagent-serve-client');

test('structured channels override the legacy terminal fallback for switching task mode', () => {
  const { composerModeFor } = require('../core/task-mode');
  const s = { kind:'claude', taskMode:'standard', cardRunMode:'pty', channel:'structured' };
  assert.equal(composerModeFor(s),'standard');
  assert.equal(composerModeFor({ ...s, channel:undefined }),'');
  assert.equal(composerModeFor({ ...s, cardRunMode:'card', channel:'pty' }),'');
  assert.equal(composerModeFor({ kind:'codex',taskMode:'lean',agentRuntime:'pty' }),'');
  assert.equal(composerModeFor({ kind:'codeagent',taskMode:'lean',codeagentRunMode:'pty' }),'');
  assert.equal(composerModeFor({ ...s, taskMode:undefined }),'');
  assert.equal(composerModeFor({ ...s, purpose:'meeting' }),'');
});

test('native prompt handoff sends the policy once, preserves retries and changes on next turn',async t=>{
  const fs=require('node:fs'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'hub-task-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {HubMemoryService}=require('../core/hub-memory-service');
  const s={id:'fixture',kind:'codeagent',taskMode:'standard',ccSessionId:'session-a'};
  const service=new HubMemoryService({dataDir:dir,homeDir:dir,sessionManager:{getSession:()=>s},hubRules:{injection:()=>null}});
  const invoke=(clientSubmissionId,prompt)=>service.withHubRules(s.id,prompt,s.kind,{clientSubmissionId},async text=>{
    service.confirmSend({sessionId:s.id,text});
    return text;
  });
  assert.equal(await invoke('slash','/help'),'/help');
  const first=await invoke('test1','question');
  assert.match(first,/标准模式/);
  assert.equal(await invoke('test2','next'),'next');
  s.taskMode='lean';
  assert.equal(await invoke('test1','question'),first);
  assert.match(await invoke('test3','third'),/精简模式/);
  assert.equal(await invoke('test4','fourth'),'fourth');
  s.taskMode='standard';
  assert.match(await invoke('test5','last'),/标准模式/);
});

test('task modes are explicit and keep project rules for the whole session', () => {
  const rules = { label:'project', version:'a', content:'stay inside' };
  for (const kind of ['codeagent','codeagent-resume','claude','codex','deepseek','deepseek-acp']) {
    const s = { kind, taskMode:'standard' };
    assert.equal(modeFor(s),'standard');
    assert.match(taskRules(s,rules).content,/stay inside[\s\S]+标准模式/);
    const lean = taskRules({ ...s,taskMode:'lean' },rules);
    assert.notEqual(lean.version,taskRules(s,rules).version);
    assert.match(lean.content,/stay inside[\s\S]+精简模式/);
    assert.equal(taskRules({kind},rules),rules);
    for(const extra of [{meetingId:'m'},{purpose:'company-ai'},{hubTeamMember:true},{codeagentMemberCard:true},{kind:'powershell'}]){
      assert.equal(taskRules({...s,...extra},rules),rules);
    }
    const throughFile = taskRules({...s,hubRulesSystem:{version:'a'}},rules);
    assert.ok(!throughFile.content.includes('stay inside'));
    assert.match(throughFile.content,/标准模式/);
    assert.ok(taskRules({...s,hubRulesSystem:{version:'old'}},rules).content.includes('stay inside'));
  }
  for(const bad of [true,{},'fast','standard ',null,'__proto__'])assert.equal(normalizeTaskMode(bad),'');
});
test('both policies have versioned receipts for updated instructions', () => {
  const {ruleIntro}=require('../core/task-mode');
  const session={kind:'codeagent',taskMode:'standard'};
  const standard=taskRules(session,null);
  assert.equal(standard.version,'task-v4-standard-only');
  assert.equal(standard.content,'标准模式。逐项核对任务要求与项目规则。用户限定工具时，全程只用指定工具。修改前查清影响范围，改后验证结果与边界。用户限定格式时，仅在核验后按该格式一次回复。其他情况简述结果、依据和未验项。');
  assert.deepEqual(taskRules({ ...session, kind:'codeagent-resume' },null),standard);
  assert.match(standard.content,/全程只用指定工具/);
  assert.match(standard.content,/仅在核验后按该格式一次回复/);
  assert.match(ruleIntro(standard),/用户要求/);
  assert.equal(taskRules({ ...session, taskMode:'lean' },null).version,'task-v3-lean-only');
  const mixed=taskRules(session,{version:'v3',label:'project',content:'project rules'});
  assert.equal(ruleIntro(mixed,label=>label),'project + 标准模式');
  assert.equal(mixed.version,'task-v4-standard-v3');
  assert.equal(mixed.content,'project rules\n\n'+standard.content);
});

test('current guidance and receipt match across all participating launch paths', () => {
  for (const kind of ['claude','codex','deepseek','deepseek-acp','hermes','kimi','opencode','qwen','pi']) {
    const standard = taskRules({kind, taskMode:'standard'},null);
    assert.equal(standard.version,'task-v3-standard-only',kind);
    assert.match(standard.content,/逐项对照任务要求/);
  }
  for (const kind of ['codeagent','codeagent-resume','claude','codex','deepseek','deepseek-acp','hermes','kimi','opencode','qwen','pi']) {
    const lean = taskRules({kind, taskMode:'lean'},null);
    assert.equal(lean.version,'task-v3-lean-only',kind);
    assert.match(lean.content,/路径明确时直读/);
  }
});
test('v3 keeps old retries byte-identical, and sends changed guidance once on an intact v2 session', async t => {
  const fs = require('node:fs'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hub-v3-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const {HubMemoryService} = require('../core/hub-memory-service');
  const s = { id:'fixture', kind:'codeagent', taskMode:'lean', ccSessionId:'sid', contextUsed:12000 };
  const rules = { label:'shared', content:'KEEP_PROJECT_RULES', version:'base' };
  const service = new HubMemoryService({dataDir:dir, homeDir:dir, sessionManager:{getSession:()=>s}, hubRules:{injection:()=>rules}});
  const run = id => service.withHubRules(s.id,'question',s.kind,{clientSubmissionId:id},async text => {
    service.confirmSend({ sessionId:s.id, text }); return text;
  });
  const modes = require('../core/task-mode');
  const stub = t.mock.method(modes,'taskRules',() => ({...rules, modeOnly:false, version:'task-v2-lean-base',
    baseVersion:'base', content: rules.content+'\n\n精简模式。直接给结果，按需用工具。改动须验证，简报未验项。' }));
  const fromOld = await run('previous');
  stub.mock.restore();
  assert.equal(await run('previous'), fromOld);
  const next = await run('updated');
  assert.match(next,/精简模式/);
  assert.doesNotMatch(next,/KEEP_PROJECT_RULES/);
  assert.equal(await run('stillUpdated'),'question');
  s.contextUsed = 80000; assert.equal(await run('large'),'question');
  s.contextUsed = 12000;
  assert.match(await run('compacted'),/KEEP_PROJECT_RULES[\s\S]+精简模式/);
});

test('CodeAgent reads providers during subscription but never creates or sends early',async()=>{
  const host = Object.assign(new EventEmitter(),{ensure:async()=>{}});
  const calls = [];
  const c = new CodeAgentServeClient({ host, cwd:process.cwd(), model:'model-a', prefetchProvider:true });
  let open, resolve;
  c._subscribe=()=>new Promise(r=>{open=r});
  c.call=async(method,url,body)=>{
    calls.push([method,url,body]);
    if(method==='GET')return new Promise(r=>{resolve=r});
    return {status:200,json:{id:'new'}};
  };
  const ready=c.start().then(()=>c.request('session/new'));
  await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,1);assert.equal(calls[0][1],'/api/v2/config/providers');
  resolve({status:200,json:{providers:[{id:'fixture',models:{'model-a':{id:'model-a'}}}]}});
  await new Promise(r=>setImmediate(r));
  assert.equal(calls.length,1);
  open();await ready;
  assert.equal(calls.length,2);assert.deepEqual(calls[1][2].model,{providerID:'fixture',id:'model-a'});
  c.close();
});
test('failed or incomplete speculative provider data never silently selects a different model',async()=>{
  const ok={status:200,json:{providers:[{id:'local',models:{chosen:{id:'chosen'}}}]}};
  for (const [early,late] of [[{status:0},ok],[{status:503,json:ok.json},ok],[{status:200,json:{providers:[]}},ok],[{status:0},{status:0}]]) {
    const host = Object.assign(new EventEmitter(),{ensure:async()=>{}});
    const c = new CodeAgentServeClient({host,cwd:process.cwd(),model:'chosen',prefetchProvider:true});
    let reads=0,created=0;
    c._subscribe=async()=>{};
    c.call=async(method,url,body)=>{
      if (method==='GET') return ++reads===1?early:late;
      created++;
      assert.deepEqual(body.model,{id:'chosen',providerID:'local'});
      return {status:200,json:{id:'new'}};
    };
    await c.start();
    if (late===ok) await c.request('session/new');
    else await assert.rejects(c.request('session/new'),/确认选定模型/);
    assert.equal(reads,2);
    assert.equal(created,late===ok?1:0);
    c.close();
  }
});

test('pinned provider reads the list once to check the route; unspecified model and unselected old sessions keep old startup',async()=>{
  // 线路已定也要核（#2998：旧线路配新模型会答不出），清单在连接阶段先读一次。
  for (const [opts,want] of [[{model:'a',provider:'p',prefetchProvider:true},1],[{model:'',prefetchProvider:true},0],[{model:'a'},0]]){
    const host = Object.assign(new EventEmitter(),{ensure:async()=>{}});
    const c = new CodeAgentServeClient({host,cwd:process.cwd(),...opts});
    let reads=0;
    c.call=async()=>{reads++;return null};
    c._subscribe=async()=>{};
    await c.start();assert.equal(reads,want);c.close();
  }
});
