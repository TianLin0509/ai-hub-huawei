'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createTeamService}=require('../main/team/service');
function harness(t, config={}, submit=null, options={}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'company-team-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const rows=[{id:'pool-a',usable:true,models:['GLM-5.2'],modelsAuthoritative:true},{id:'pool-b',usable:true,models:['MiniMax-M2.7'],modelsAuthoritative:true}];
  const sessions=new Map([['lead-0001',{id:'lead-0001',kind:'codeagent',cwd:dir}]]),created=[],sent=[];
  const deps={company:true,getHubDataDir:()=>dir,getConfig:()=>config,listAccounts:()=>({recommendedId:'pool-a',rows}),
    sessionManager:{getSession:id=>sessions.get(id),isAgentTurnActive:()=>false},commandPath:()=>path.join(dir,'hub-team.cmd'),
    createSession:async request=>{created.push(request);const s={id:`member-${created.length}xxx`,kind:request.kind};sessions.set(s.id,s);return s;},
    submitPrompt:async(sid,text)=>{sent.push({sid,text});return submit?submit(sid,text):{ok:true};},...options};
  const service=createTeamService(deps);
  t.after(()=>{service.freeze();service.stop();});return {service,rows,created,sent,sessions,deps,dir};
}
const member=(account='pool-a',model='GLM-5.2')=>({role:'实现',task:'在临时目录实现',account,model});
const coding = require('../core/coding-driver').enabled() ? test : test.skip;
const pinned = 'GLM-5.3', auto = 'GLM-5.3-CodeAgent-Auto', unexpected = 'deepseek-v4.1-flash-1017';
async function proposedModel(h) {
  h.rows[0].models = [pinned];
  const { planId } = await h.service.invoke('lead-0001','propose',{goal:'复核圆桌关窗竞态',members:[member('pool-a',pinned)]});
  return h.service.decide({leadSid:'lead-0001',planId,approve:true});
}
coding('只读的 CodeAgent 成员收到的开工指引不再让它自己招人，能正确交付证据', async t => {
  const h = harness(t);
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: '复核群聊重复回复',
    members: [{ ...member(), role:'观察', access:'read', task:'追踪重复发言，回报结论' }] });
  await h.service.decide({leadSid:'lead-0001', planId:plan.planId, approve:true});
  await h.service.flush('lead-0001');
  const msg=h.sent.find(m=>m.sid==='member-1xxx').text;
  assert.match(msg, /只读成员/);
  assert.doesNotMatch(msg, /你也可以自己 propose|由你招人/);
  assert.match(msg, /不能再招|不能招人/);
  assert.match(msg, /send --to lead.*--deliver/);
  await assert.rejects(h.service.invoke('member-1xxx','propose', {goal:'委派',members:[member()]}), /只读/);
});

coding('成员启动配置与点名不一致，不能把原计划改掉再发开工任务', async t => {
  const h = harness(t, {}, null, {createSession: async () => {
    const child = {id:'wrong-0001',kind:'codeagent',fixedModel:unexpected,hubTeamMember:true};
    h.sessions.set(child.id, child);
    return child;
  }});
  const result = await proposedModel(h);
  assert.equal(result.created.length, 0);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0], /模型|型号/);
  assert.equal(h.service.listTeams()[0].plans[0].members[0].model, pinned);
  await h.service.flush('lead-0001');
  assert.equal(h.sent.some(row => row.sid === 'wrong-0001'), false);
});

coding('选了 GLM，原生作答却是 DeepSeek，交卷转为提醒，校正后可正常交卷', async t => {
  const h = harness(t);
  await proposedModel(h);
  const sid = 'member-1xxx';
  const file = path.join(h.dir, 'answer.jsonl');
  // 接收交卷时回合还没结束，旧缓存与本轮实际模型不同。只认该会话绑定文件的新答复。
  const record = model => fs.writeFileSync(file, JSON.stringify({ type:'assistant', timestamp:new Date(Date.now()+30).toISOString(),
    message:{role:'assistant',model,content:'原生回答正文不进核对信息'} })+'\n');
  Object.assign(h.sessions.get(sid), { transcriptPath:file, fixedModel:pinned, codeagentActualModel:'Glm-5.3' });
  record(unexpected);
  const deliver = () => h.service.invoke(sid,'send',{to:'lead',deliver:true,message:'对照日志显示首次关闭耗时 335ms'});
  const wrong = await deliver();
  assert.ok(wrong.modelMismatch);
  assert.match(wrong.note,/不一致/);
  const status = async () => (await h.service.invoke('lead-0001','status',{})).members.find(m => m.memberId==='m1');
  assert.ok(!(await status()).delivered);
  assert.equal((await status()).model, pinned);
  assert.equal((await status()).replyModel, unexpected);
  await h.service.flush('lead-0001');
  const alert = h.service.listTeams()[0].messages.find(m => m.from === 'm1' && m.to === 'lead');
  assert.equal(!!alert.deliver, false);
  assert.ok(alert.brief.includes('不一致') || h.sent.some(r=>r.text.includes('不一致')));
  assert.doesNotMatch(JSON.stringify(alert),/原生回答正文/);
  record('Glm-5.3');
  assert.equal((await deliver()).status, 'queued');
  assert.equal((await status()).delivered, true);
  assert.equal((await status()).replyModel, 'Glm-5.3');
});

// 卡片工具调用发生时，本轮回复尚未结束。此时会话元数据仍可能是上一轮，原生记录已写入本轮的工具调用。
async function nativeCard(t, requested) {
  const h = harness(t);
  h.rows[0].models = [requested];
  const { planId } = await h.service.invoke('lead-0001','propose',{goal:'复核群聊重复发送',members:[member('pool-a',requested)]});
  await h.service.decide({leadSid:'lead-0001',planId,approve:true});
  const sid = 'member-1xxx', session = h.sessions.get(sid);
  const id = 'card-round', file = path.join(h.dir,id+'.jsonl');
  const client = {sessionId:id, locateTranscript:()=>file};
  Object.assign(session, {codeagentRunMode:'serve',ccSessionId:id,currentModel:{id:requested},fixedModel:requested});
  h.deps.sessionManager.sessions = new Map([[sid,{info:session,cardDriver:true,pty:{client}}]]);
  return {h,session,client,
    record:(model,ts=Date.now()+30)=>fs.writeFileSync(file, JSON.stringify({type:'assistant',timestamp:new Date(ts).toISOString(),
      message:{role:'assistant',model,content:[{type:'tool_use',name:'Bash',id:'unit',input:{command:'本轮工具正文不进入小队状态'}}]}})+'\n'),
    deliver:()=>h.service.invoke(sid,'send',{to:'lead',deliver:true,message:'群聊回车只提交了一次，已核对交互记录'}),
    status:async ()=>(await h.service.invoke('lead-0001','status',{})).members.find(m=>m.memberId==='m1')};
}

for (const [chosen, other] of [[pinned,unexpected],[unexpected,'Glm-5.3']]) {
  coding('默认卡片交卷不能采信旧型号，当前点名 '+chosen, async t => {
    const c = await nativeCard(t,chosen);
    c.session.codeagentActualModel = chosen;
    c.record(other);
    assert.equal((await c.deliver()).modelMismatch,true);
    const wrong = await c.status();
    assert.equal(wrong.replyModel,other);
    assert.ok(!wrong.delivered);
    c.session.codeagentActualModel = other;
    c.record(chosen);
    await c.deliver();
    const corrected = await c.status();
    assert.ok(corrected.delivered);
    assert.equal(corrected.replyModel,chosen);
    assert.ok(!corrected.modelMismatch && !corrected.replyModelUnverified);
    assert.doesNotMatch(JSON.stringify(c.h.service.listTeams()),/本轮工具正文/);
  });
}

coding('同一成员返工后只计本次派活以后的记录，换任务时正在读的旧回执也失效', async t => {
  const {evidence,compare} = require('../main/team/reply-identity');
  const c = await nativeCard(t,pinned);
  const writerFor = id => c.h.deps.sessionManager.sessions.get(id);
  const member = {kind:'codeagent',sid:c.session.id,planId:'fix',requestedModel:pinned,joinedAt:10,lastAsk:{id:'a',at:30}};
  c.record(unexpected,20);
  assert.equal((await evidence(c.session,member,writerFor)).model,'');
  c.record(unexpected,40);
  const proof = await evidence(c.session,member,writerFor);
  assert.ok(compare(member,proof,c.session).mismatch);
  member.lastAsk = {id:'b',at:50};
  assert.ok(compare(member,proof,c.session).unverified);
  c.record(pinned,60);
  assert.equal((await evidence(c.session,member,writerFor)).model,pinned);
});

coding('卡片记录旧、会话不符、定位不到时保留消息并明确标成未核实，不能冒用缓存', async t => {
  const c = await nativeCard(t,pinned);
  c.session.codeagentActualModel = unexpected;
  c.record(unexpected,1);
  for (const invalid of ['stale','unbound','missing']) {
    if (invalid==='unbound') { c.record(unexpected); c.client.sessionId='another'; }
    if (invalid==='missing') { c.client.sessionId=c.session.ccSessionId; c.client.locateTranscript=()=>{throw Error('测试定位失败')}; }
    const res = await c.deliver();
    assert.ok(res.replyModelUnverified && !res.modelMismatch, invalid);
    assert.match(res.note,/未核实/);
    const row = await c.status();
    assert.ok(row.replyModelUnverified && !row.replyModel && !row.modelMismatch,invalid);
    assert.ok(!row.delivered, '未核实不能计为指定成员已交卷 '+invalid);
    const message = c.h.service.listTeams()[0].messages.find(m=>m.id===res.messageId);
    assert.ok(message && !message.deliver, '原文应作为进展送达');
  }
});

coding('普通对话：Auto 可以分流，保留用户原选择和实际型号，不判切换失败', () => {
  const {observeModel} = require('../core/codeagent-models');
  const s = {id:'selected',kind:'codeagent',currentModel:{id:auto},fixedModel:auto};
  const seen = observeModel(s, unexpected, { followActual:true });
  assert.ok(!seen.mismatch);
  assert.equal(seen.fields.codeagentActualModel, unexpected);
  assert.ok(!seen.fields.fixedModel);
  assert.ok(!observeModel(s, 'Glm-5.3', { followActual:true })?.mismatch);
});
coding('CodeAgent 自动分流凭本轮原生回执收工，向负责人说明实际型号，不能当成指定 GLM 的复核', async t => {
  const c = await nativeCard(t,auto);
  c.record(unexpected,1);
  assert.ok((await c.deliver()).replyModelUnverified);
  assert.ok(!(await c.status()).delivered);
  c.record(unexpected);
  const res = await c.deliver();
  const row = await c.status();
  assert.ok(row.delivered && !row.modelMismatch && !row.replyModelUnverified);
  assert.equal(row.model,auto);
  assert.equal(row.replyModel,unexpected);
  const msg = c.h.service.listTeams()[0].messages.find(m => m.id === res.messageId);
  assert.ok(msg.deliver && msg.brief.includes(unexpected) && msg.brief.includes('自动'));
  const { canRecall } = require('../main/team/reply-identity');
  assert.equal(canRecall({kind:'codeagent', model:pinned}, {...row, requestedModel:auto}), false);
});
coding('未批计划的负责人切到只读随后休眠，不能通过旧计划创建成员', async t => {
  const h=harness(t,{},null,{
    isResumable:id=>id==='lead-0001',
    getSessionMetadata:id=>({id,kind:'codeagent',permissionMode:'plan',status:'dormant'}),
  });
  const key={leadSid:'lead-0001'};
  const plan=await h.service.invoke(key.leadSid,'propose',{goal:'核对群聊计划',members:[member()]});
  assert.equal(plan.status,'pending');
  key.planId=plan.planId;
  h.sessions.delete(key.leadSid);
  await assert.rejects(h.service.decide({...key,approve:true}),/权限|只读/);
  assert.equal(h.created.length,0);
  assert.equal((await h.service.decide({...key,approve:false})).status,'rejected');
});
test('company plans create only CodeAgent, preserve account/model intent, and deliver both ways',async t=>{
  const h=harness(t),plan=await h.service.invoke('lead-0001','propose',{goal:'目标',members:[member(),member('pool-b','MiniMax-M2.7')]});
  assert.equal(h.created.length,0);await assert.rejects(h.service.invoke('lead-0001','decide',{}),/未知动作/);
  const approved=await h.service.decide({leadSid:'lead-0001',planId:plan.planId,approve:true});assert.equal(approved.created.length,2);
  assert.deepEqual(h.created.map(r=>[r.kind,r.opts.codeagentPoolPick,r.opts.model,r.opts.codeagentModelPick]),[['codeagent','pool-a','GLM-5.2',true],['codeagent','pool-b','MiniMax-M2.7',true]]);
  assert.ok(h.created.every(r=>r.opts.codeagentAccount==='pool'),'session manager must actually enter the pool-account launch path');
  assert.ok(h.created.every(r=>r.opts.openInBackground===true),'team creation must preserve the current view');
  assert.ok(h.created.every(r=>r.opts.hubTeamMember===true),'members are marked so their system prompt skips the team guide (R47)');
  for(let i=0;i<4;i++){await new Promise(r=>setImmediate(r));await h.service.flush('lead-0001');}
  assert.ok(h.sent.some(s=>s.text.includes('由负责人用 hub-team propose 创建成员')));assert.ok(h.sent.every(s=>!s.text.includes('本团队只使用 CodeAgent')));assert.ok(h.sent.every(s=>!s.text.includes('ai-peers')&&!s.text.includes('\u7530\u54e5')));
  await h.service.invoke('member-1xxx','send',{to:'lead',message:'成员回复',wake:true});
  await h.service.flush('lead-0001');assert.ok(h.sent.some(s=>s.sid==='lead-0001'&&s.text.includes('成员回复')));
  const dismissed=await h.service.invoke('lead-0001','dismiss',{memberId:'m1'});
  assert.match(dismissed.note,/用户/);assert.doesNotMatch(dismissed.note,/\u7530\u54e5/);
});
test('company rejects unsupported kinds, malformed model names, and unavailable accounts',async t=>{
  const h=harness(t);
  for(const value of [{...member(),kind:'claude'},{...member(),kind:'powershell'},member('missing'),member('pool-a','not a model')])
    await assert.rejects(h.service.invoke('lead-0001','propose',{goal:'目标',members:[value]}));
  h.rows[0].usable=false;await assert.rejects(h.service.invoke('lead-0001','propose',{goal:'目标',members:[member()]}),/账号不可用/);
  assert.equal(h.created.length,0);
});
test('company proposals and approval edits preserve the shared model ID characters and length',async t=>{
  const h=harness(t);
  const model='GLM-5.2-Auto(Volcano-MaaS)@preview+fast[1m]';
  const edited='G'.repeat(164);
  h.rows[0].models.push(model,edited);
  const p=await h.service.invoke('lead-0001','propose',{goal:'保留模型名',members:[member('pool-a',model)]});
  assert.equal(h.service.listTeams()[0].plans[0].members[0].model,model);
  await h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true,edits:[{model:edited}]});
  assert.equal(h.created[0].opts.model,edited);
});
test('approval revalidates account/model edits before creating any member',async t=>{
  const h=harness(t),p=await h.service.invoke('lead-0001','propose',{goal:'目标',members:[member()]});
  await assert.rejects(h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true,edits:[{account:'pool-b',model:'not a model'}]}),/模型名称/);
  assert.equal(h.created.length,0);assert.equal(h.service.listTeams()[0].plans[0].status,'pending');
  await h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true,edits:[{account:'pool-b',model:'MiniMax-M2.7'}]});
  assert.equal(h.created[0].opts.model,'MiniMax-M2.7');
});
test('company rejects an ordinary shell lead and preserves a plan when its account becomes unavailable',async t=>{
  const h=harness(t);
  h.sessions.set('shell-0001',{id:'shell-0001',kind:'powershell'});
  await assert.rejects(h.service.invoke('shell-0001','propose',{goal:'目标',members:[member()]}),
    require('../core/coding-driver').enabled() ? /普通 CodeAgent、DSH、Claude Code 或 Codex 会话/ : /CodeAgent 会话/);
  const p=await h.service.invoke('lead-0001','propose',{goal:'目标',members:[member()]});
  h.rows[0].usable=false;
  await assert.rejects(h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true}),/账号不可用/);
  assert.equal(h.created.length,0);assert.equal(h.service.listTeams()[0].plans[0].status,'pending');
});
test('company omitted or empty model preserves each pool account default despite Hub defaults',async t=>{
  const h=harness(t,{defaultModels:{codeagent:'MiniMax-M2.7'}});
  const omitted=member();delete omitted.model;
  const p=await h.service.invoke('lead-0001','propose',{goal:'沿用号池模型',members:[omitted,member('pool-b','')]});
  const approved=await h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true});
  assert.equal(approved.created.length,2);assert.deepEqual(approved.failed,[]);
  assert.deepEqual(h.created.map(r=>[r.kind,r.opts.codeagentAccount,r.opts.codeagentPoolPick]),[['codeagent','pool','pool-a'],['codeagent','pool','pool-b']]);
  for(const request of h.created){
    assert.equal(Object.hasOwn(request.opts,'model'),false,'the account must supply its own default model');
    assert.notEqual(request.opts.codeagentModelPick,true,'an omitted model is not an explicit model selection');
  }
});
test('company approval can clear a model and change accounts without inheriting Hub model defaults',async t=>{
  const h=harness(t,{defaultModels:{codeagent:'GLM-5.2'}});
  const p=await h.service.invoke('lead-0001','propose',{goal:'审批时沿用账号模型',members:[member()]});
  const approved=await h.service.decide({leadSid:'lead-0001',planId:p.planId,approve:true,edits:[{account:'pool-b',model:''}]});
  assert.equal(approved.created.length,1);assert.deepEqual(approved.failed,[]);
  assert.equal(h.created[0].opts.codeagentAccount,'pool');assert.equal(h.created[0].opts.codeagentPoolPick,'pool-b');
  assert.equal(Object.hasOwn(h.created[0].opts,'model'),false);assert.notEqual(h.created[0].opts.codeagentModelPick,true);
  assert.equal(h.service.listTeams()[0].plans[0].members[0].model,'');
});
test('company only permits model selection and rejects other tuning at plan and member level',async t=>{
  const h=harness(t);
  for(const key of ['effort','codexSpeedTier','fastMode','speed']){
    await assert.rejects(h.service.invoke('lead-0001','propose',{goal:'无效调优',members:[{...member(),[key]:'high'}]}),/公司组队计划只支持选择账号和模型/);
    await assert.rejects(h.service.invoke('lead-0001','propose',{goal:'无效调优',members:[member()],[key]:'high'}),/公司组队计划只支持选择账号和模型/);
  }
  assert.equal(h.created.length,0);assert.equal(h.service.listTeams().length,0);
});

test('a stop pressed while a team message is being pasted counts as not delivered and notifies the lead',async t=>{
  const h=harness(t,{},sid=>sid==='lead-0001'?{ok:true}:{ok:true,stopped:true,notSent:true});
  const plan=await h.service.invoke('lead-0001','propose',{goal:'目标',members:[member()]});
  await h.service.decide({leadSid:'lead-0001',planId:plan.planId,approve:true});
  for(let i=0;i<4;i++){await new Promise(r=>setImmediate(r));await h.service.flush('member-1xxx');await h.service.flush('lead-0001');}
  const status=await h.service.invoke('lead-0001','status',{});
  assert.ok((status.undelivered||[]).some(m=>m.to==='m1'&&m.state==='failed'),'stopped paste must stay undelivered');
  assert.ok(h.sent.some(s=>s.sid==='lead-0001'&&s.text.includes('没送达')),'lead must be told the message was not delivered');
});
test('a stop pressed after Enter keeps the message as possibly delivered instead of inviting a duplicate resend',async t=>{
  const h=harness(t,{},sid=>sid==='lead-0001'?{ok:true}:{ok:true,stopped:true,notSent:false});
  const plan=await h.service.invoke('lead-0001','propose',{goal:'目标',members:[member()]});
  await h.service.decide({leadSid:'lead-0001',planId:plan.planId,approve:true});
  for(let i=0;i<4;i++){await new Promise(r=>setImmediate(r));await h.service.flush('member-1xxx');await h.service.flush('lead-0001');}
  const status=await h.service.invoke('lead-0001','status',{});
  assert.ok((status.undelivered||[]).some(m=>m.to==='m1'&&m.state==='unconfirmed'),'stopped after submit must be unconfirmed, not failed');
  assert.ok(!(status.undelivered||[]).some(m=>m.to==='m1'&&m.state==='failed'));
  assert.ok(h.sent.some(s=>s.sid==='lead-0001'&&s.text.includes('可能已送达')),'lead must be asked to check before resending');
});

async function readyTeam(t, submit, options={}) {
  let activeSubmit=null;
  const h=harness(t,{},(sid,text)=>activeSubmit?activeSubmit(sid,text):{ok:true},options);
  const plan=await h.service.invoke('lead-0001','propose',{goal:'送达状态',members:[member()]});
  await h.service.decide({leadSid:'lead-0001',planId:plan.planId,approve:true});
  for(let i=0;i<4;i++){await new Promise(r=>setImmediate(r));await h.service.flush('lead-0001');}
  activeSubmit=submit; h.sent.length=0;
  return h;
}

test('sending is visible to both participants and summary; overdue receipt stays single-flight until confirmed',async t=>{
  let clock=100000,resolve;
  const h=await readyTeam(t,()=>new Promise(r=>{resolve=r;}),{now:()=>clock});
  const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'等待回执'});
  const pending=h.service.flush('lead-0001');
  const sender=await h.service.invoke('lead-0001','status');
  assert.equal(sender.undelivered.find(m=>m.id===messageId).stage,'sending');
  const receiver=await h.service.invoke('member-1xxx','status');
  assert.equal(receiver.pendingForYou.find(m=>m.id===messageId).state,'sending');
  assert.equal(h.service.listTeams()[0].messages.find(m=>m.id===messageId).targetSessionId,'member-1xxx');
  clock+=60000;
  assert.equal((await h.service.invoke('lead-0001','status')).undelivered.find(m=>m.id===messageId).stage,'sending');
  clock+=2*60000;
  const late=(await h.service.invoke('lead-0001','status')).undelivered.find(m=>m.id===messageId);
  assert.equal(late.stage,'unconfirmed');assert.equal(late.state,'sending');assert.equal(late.waitedMs,180000);
  assert.match(late.reason,/暂未收到确认/);assert.match(late.reason,/不会自动重发/);assert.equal(late.retryAt,null);
  await h.service.flush('lead-0001');assert.equal(h.sent.length,1);
  resolve({ok:true});await pending;
  const delivered=(await h.service.invoke('member-1xxx','read',{messageId})).delivery;
  assert.equal(delivered.state,'sent');assert.match(delivered.reason,/不代表/);
  assert.equal((await h.service.invoke('lead-0001','status')).undelivered.some(m=>m.id===messageId),false);
});

test('restart keeps an in-flight delivery visible and never replays its uncertain result',async t=>{
  let resolve;
  const h=await readyTeam(t,()=>new Promise(r=>{resolve=r;}));
  const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'重启中的消息'});
  const pending=h.service.flush('lead-0001');
  const restored=createTeamService(h.deps);
  const record=(await restored.invoke('member-1xxx','status')).pendingForYou.find(m=>m.id===messageId);
  assert.equal(record.state,'unconfirmed');assert.match(record.reason,/重启/);
  await restored.flush('lead-0001');assert.equal(h.sent.length,1);
  restored.freeze();resolve({ok:true});await pending;
});

test('unknown submit exceptions and missing receipts stay unconfirmed without automatic replay',async t=>{
  for(const mode of ['throw','empty']) {
    const h=await readyTeam(t,sid=>{if(sid==='lead-0001')return {ok:true};if(mode==='throw')throw Error('transport closed after Enter');return undefined;});
    const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:mode});
    await h.service.flush('lead-0001');
    for(let i=0;i<3;i++){await new Promise(r=>setImmediate(r));await h.service.flush('lead-0001');}
    assert.equal((await h.service.invoke('member-1xxx','status')).pendingForYou.find(m=>m.id===messageId).state,'unconfirmed');
    assert.equal(h.sent.filter(m=>m.sid==='member-1xxx').length,1);
  }
});

test('preflight rejections fail without retrying or restarting the recipient',async t=>{
  for(const error of ['no-session','bad-request']) for(const explicit of [false,true]) {
    let clock=100000,restarts=0;
    const receipt={ok:false,error,...(explicit?{notSent:true}:{})};
    const h=await readyTeam(t,sid=>sid==='lead-0001'?{ok:true}:receipt,{now:()=>clock,restartSession:async()=>{restarts++;return {ok:true};}});
    const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'preserve rejected message'});
    await h.service.flush('lead-0001');
    const record=(await h.service.invoke('lead-0001','status')).messages.find(m=>m.id===messageId);
    assert.equal(record.state,'failed',error+' explicit='+explicit);
    assert.equal(record.retryAt,null);
    assert.doesNotMatch(record.reason,/可能已送达/);
    assert.equal((await h.service.invoke('member-1xxx','status')).pendingForYou.some(m=>m.id===messageId),false);
    for(let i=0;i<5;i++){clock+=30*60000;await new Promise(r=>setImmediate(r));await h.service.flush('lead-0001');}
    assert.equal(h.sent.filter(m=>m.sid==='member-1xxx').length,1);
    assert.equal(restarts,0);
    assert.ok((await h.service.invoke('lead-0001','status')).undelivered.find(m=>m.id===messageId).text.includes('preserve rejected message'));
  }
});

test('IPC-wrapped exceptions and stuck acknowledgements are uncertain even when ok is true',async t=>{
  for(const receipt of [{ok:false,error:'send-threw'}, {ok:false,error:'cli-exited'}, {ok:false,error:'no-session',unconfirmed:true}, {ok:false,error:'bad-request',notSent:false}, {ok:false,error:'no-session',stopped:true}, {ok:false,error:'bad-request',sendStatus:'stuck'}, {ok:false,error:'transport-error'}, {ok:true,sendStatus:'stuck',acknowledgementSource:null}, {ok:false,sendStatus:'content-mismatch'}]) {
    const h=await readyTeam(t,sid=>sid==='lead-0001'?{ok:true}:receipt);
    const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'未知送达'});
    await h.service.flush('lead-0001');await new Promise(r=>setImmediate(r));await h.service.flush('lead-0001');
    assert.equal((await h.service.invoke('lead-0001','status')).messages.find(m=>m.id===messageId).state,'unconfirmed');
    assert.equal(h.sent.filter(m=>m.sid==='member-1xxx').length,1);
  }
});

test('queued retry reports its delay; stopped not-sent bodies are excluded from recipient tasks',async t=>{
  let clock=100000,stopped=false;
  const h=await readyTeam(t,sid=>sid==='lead-0001'?{ok:true}:{ok:false,notSent:true,stopped,message:'输入框有草稿'}, {now:()=>clock});
  const first=await h.service.invoke('lead-0001','send',{to:'m1',message:'草稿保护'});
  await h.service.flush('lead-0001');clock+=1000;
  let record=(await h.service.invoke('lead-0001','status')).messages.find(m=>m.id===first.messageId);
  assert.equal(record.stage,'queued');assert.equal(record.retryAt,160000);assert.equal(record.waitedMs,1000);assert.match(record.reason,/草稿/);
  stopped=true;clock=160000;await h.service.flush('lead-0001');
  const receiver=await h.service.invoke('member-1xxx','status');
  assert.equal(receiver.pendingForYou.some(m=>m.id===first.messageId),false);
  record=receiver.messages.find(m=>m.id===first.messageId);
  assert.equal(record.state,'failed');assert.equal(record.retryAt,null);
  assert.equal(Object.hasOwn(record,'text'),false);
  assert.ok((await h.service.invoke('lead-0001','status')).undelivered.find(m=>m.id===first.messageId).text.includes('草稿保护'));
});

test('stale busy reconciliation holds the delivery lock and sends one message after same-turn completion',async t=>{
  let busy=false,release,checks=0;
  const h=await readyTeam(t,()=>({ok:true}),{reconcileTurn:async()=>{checks++;await new Promise(r=>{release=r;});busy=false;return {reconciled:true,reason:'同回合已完成'};}});
  h.deps.sessionManager.isAgentTurnActive=sid=>sid==='member-1xxx'&&busy;
  busy=true;
  const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'只送一次'});
  const pending=h.service.flush('lead-0001');
  await h.service.flush('lead-0001');assert.equal(checks,1);assert.equal(h.sent.length,0);
  release();await pending;await h.service.flush('lead-0001');
  assert.equal(h.sent.length,1);
  assert.equal((await h.service.invoke('lead-0001','status')).messages.find(m=>m.id===messageId).state,'sent');
});

test('missing completion evidence and reconciliation errors preserve busy state without sending or restarting',async t=>{
  for(const throws of [false,true]) {
    const h=await readyTeam(t,()=>({ok:true}),{reconcileTurn:async()=>{if(throws)throw Error('record unavailable');return {reconciled:false,reason:'缺少同回合完成证据，等待核对'};}});
    h.deps.sessionManager.isAgentTurnActive=sid=>sid==='member-1xxx';
    const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'保持排队'});
    await h.service.flush('lead-0001');
    assert.equal(h.sent.length,0);
    const row=(await h.service.invoke('lead-0001','status')).undelivered.find(m=>m.id===messageId);
    assert.equal(row.state,'queued');assert.match(row.reason,/核对/);
  }
});

test('a member dismissed during reconciliation never receives the pending task',async t=>{
  let busy=false,release;
  const h=await readyTeam(t,()=>({ok:true}),{reconcileTurn:async()=>{await new Promise(r=>{release=r;});busy=false;return {reconciled:true};}});
  h.deps.sessionManager.isAgentTurnActive=sid=>sid==='member-1xxx'&&busy;busy=true;
  const {messageId}=await h.service.invoke('lead-0001','send',{to:'m1',message:'离队时不可发送'});
  const pending=h.service.flush('lead-0001');
  await h.service.invoke('lead-0001','dismiss',{memberId:'m1'});
  release();await pending;
  assert.equal(h.sent.length,0);
  assert.equal((await h.service.invoke('lead-0001','status')).messages.find(m=>m.id===messageId).state,'failed');
});

const flushTimes = async (h, n = 4) => { for (let i = 0; i < n; i++) { await new Promise(r => setImmediate(r)); await h.service.flush('lead-0001'); } };
const personalService = (t, extra = {}) => {
  let clock = 1000000; const running = new Set();
  const h = harness(t, {}, null, { now: () => clock, listAccounts: () => ({ recommendedId: 'personal', rows: [
    { id: 'personal', personal: true, usable: true, models: ['GLM-5.2'], modelsAuthoritative: true, sharedNote: '共用额度说明' }] }), ...extra });
  h.deps.sessionManager.isAgentTurnActive = id => running.has(id);
  return { ...h, running, advance: ms => { clock += ms; } };
};
const worker = i => ({ role: `成员${i}`, task: `任务${i}` });

test('an empty pool recruits on the personal account through the ordinary personal launch path', async t => {
  const h = personalService(t);
  const accounts = await h.service.invoke('lead-0001', 'accounts');
  assert.match(accounts.note, /号池没有可用号/);
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: '单号组队', members: [worker(1)] });
  const approved = await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  assert.deepEqual(approved.created, ['m1']); assert.match(approved.sharedAccountNote, /共用同一个号的额度与并发/);
  assert.equal(h.created[0].opts.codeagentAccount, 'personal'); assert.equal(h.created[0].opts.codeagentPoolPick, undefined);
  const team = h.service.listTeams()[0];
  assert.equal(team.members[0].account, 'personal'); assert.match(team.members[0].sharedNote, /共用同一个号/);
  await flushTimes(h);
  assert.ok(h.sent.some(s => s.sid === 'member-1xxx' && s.text.includes('组队开工')));
  assert.ok(h.sent.some(s => s.sid === 'lead-0001' && s.text.includes('共用同一个号的额度与并发')), 'the lead receipt states the cost');
});

test('members beyond the personal limit queue without errors and start when a slot frees', async t => {
  const h = personalService(t);
  const plan = await h.service.invoke('lead-0001', 'propose', { goal: '单号组队', members: [1, 2, 3, 4].map(worker) });
  const approved = await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  assert.equal(approved.created.length, 4); assert.deepEqual(approved.failed, []);
  const kicked = () => h.sent.filter(s => s.text.includes('组队开工')).map(s => s.sid);
  await flushTimes(h, 6);
  assert.deepEqual(kicked(), ['member-1xxx', 'member-2xxx', 'member-3xxx']);
  const waiting = h.service.listTeams()[0].messages.find(m => m.to === 'm4');
  assert.equal(waiting.state, 'queued'); assert.match(waiting.reason, /排队等空位/);
  for (const sid of kicked()) h.running.add(sid);
  h.advance(31000); await flushTimes(h);
  assert.equal(kicked().length, 3, 'running members keep their slots after the claim expires');
  h.running.delete('member-2xxx'); await flushTimes(h);
  assert.deepEqual(kicked(), ['member-1xxx', 'member-2xxx', 'member-3xxx', 'member-4xxx']);
});

test('the personal limit does not apply to pool members', async t => {
  const h = harness(t), plan = await h.service.invoke('lead-0001', 'propose', { goal: '号池', members: [1, 2, 3, 4].map(i => ({ ...worker(i), account: 'pool-a', model: 'GLM-5.2' })) });
  await h.service.decide({ leadSid: 'lead-0001', planId: plan.planId, approve: true });
  await flushTimes(h, 6);
  assert.equal(h.sent.filter(s => s.text.includes('组队开工')).length, 4);
  assert.ok(h.created.every(r => r.opts.codeagentAccount === 'pool' && r.opts.codeagentPoolPick === 'pool-a'));
});

test('an unavailable personal account gives the login reason instead of a pool error', async t => {
  const h = personalService(t, { listAccounts: () => ({ recommendedId: '', rows: [{ id: 'personal', personal: true, usable: false, unavailableReason: '个人账号还没登录，请先在左栏「Token」登录' }] }) });
  await assert.rejects(h.service.invoke('lead-0001', 'propose', { goal: '单号', members: [{ ...worker(1), account: 'personal' }] }), /还没登录/);
  assert.equal(h.created.length, 0);
});
