'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createPeer } = require('../core/hub-cli/coding-peer');
const { harness } = require('./helpers/team-tree-harness');
const coding = require('../core/coding-driver').enabled() ? test : test.skip;
const glm = 'GLM-5.2-WX';
const flash = 'deepseek-v4.1-flash-1017';
const task = '请独立核对圆桌的关闭后立即重开场景，指出一处延时风险。';
const input = { sub: 'run', model: flash, task };
const answer = { model: flash, content: '建议补充等待目录解锁的对照用例。', finish: 'stop', reasoning: 'internal only' };
const sessions = { a: { kind: 'claude', companyRoute: 'proxy' }, b: { kind: 'codeagent' } };
function fixture(t, run, options = {}) {
  const service = createPeer({ run, getSession: sid => sessions[sid],
    resolve: () => ({ models: [glm, flash], source: 'company' }), ...options });
  t.after(() => service.stop());
  return service;
}

coding('快答同一命令取回，慢答沿用最初编号，无效等待时间零发送', async t => {
  let calls = 0;
  const ready = fixture(t, async () => { calls++; return answer; });
  for (const seconds of [0, 0.5, -1, 61, null, '8']) {
    await assert.rejects(ready.invoke('a', { ...input, seconds }), /等待时间/);
  }
  assert.equal(calls, 0);
  const result = await ready.invoke('a', { ...input, seconds: 8 });
  assert.equal(result.status, 'done');
  assert.equal(result.answer, answer.content);
  assert.equal(result.actualModel, flash);
  assert.equal(result.next, undefined);
  const again = await ready.invoke('a', { ...input, seconds: 3 });
  assert.equal(again.duplicate, true);
  assert.equal(again.id, result.id);
  assert.equal(calls, 1);
  let release;
  const delayed = fixture(t, async () => { calls++; return new Promise(r => { release = r; }); });
  const slow = await delayed.invoke('a', { ...input, seconds: 1 });
  assert.equal(slow.status, 'running');
  assert.match(slow.next, new RegExp('wait --id ' + slow.id));
  const wait = delayed.invoke('a', { ...input, seconds: 1 });
  release(answer);
  const done = await wait;
  assert.equal(done.id, slow.id);
  assert.equal(done.duplicate, true);
  assert.equal(done.status, 'done');
  assert.equal(calls, 2);
});

coding('重复请求复用同一份结果，其他会话看不到材料、结果和思考过程', async t => {
  let count = 0;
  const review = fixture(t, async req => { count++; assert.equal(req.task, task); return answer; });
  const [a, b] = await Promise.all([review.invoke('a', input), review.invoke('a', input)]);
  assert.equal(b.id, a.id);
  assert.equal(b.duplicate, true);
  const result = await review.invoke('a', { sub: 'wait', id: a.id });
  assert.equal(a.next, 'hub peer wait --id ' + a.id + ' --seconds 30');
  assert.match(a.note, /勿重复提交/);
  assert.equal(result.status, 'done');
  assert.equal(result.answer, answer.content);
  assert.equal(result.next, undefined);
  assert.equal(result.actualModel, flash);
  assert.equal((await review.invoke('a', input)).duplicate, true);
  assert.equal(count, 1);
  assert.equal((await review.invoke('b', { sub: 'list' })).jobs.length, 0);
  const list = await review.invoke('a', { sub: 'list' });
  assert.equal(list.jobs.length, 1);
  assert.doesNotMatch(JSON.stringify(list), /answer|复核圆桌|reasoning|internal/);
  for (const sub of ['status', 'wait', 'cancel']) await assert.rejects(review.invoke('b', { sub, id: a.id }), /当前会话/);
});

coding('换型号、输出中断、只有思考或只返回工具调用不冒充通过；错误中不回显上游信息', async t => {
  let count = 0;
  const outcomes = [{ ...answer, finish: 'length' }, { ...answer, model: glm }, { ...answer, content: '' },
    { ...answer, toolCalls: [{ name: 'command' }] }, { ...answer, finish: null }, new Error('unsafe upstream diagnostics')];
  const review = fixture(t, async () => {
    const r = outcomes[count++];
    if (r instanceof Error) throw r;
    return r;
  });
  for (const [i] of outcomes.entries()) {
    const { id } = await review.invoke('a', { ...input, task: task + i });
    const result = await review.invoke('a', { sub: 'wait', id });
    assert.equal(result.status, 'failed');
    assert.doesNotMatch(JSON.stringify(result), /unsafe|internal|answer|reasoning/);
  }
  assert.equal(count, outcomes.length);
});

coding('取消与超时使迟到回复失效，不产生第二次请求', async t => {
  let finish, signal;
  const review = fixture(t, req => new Promise(r => { finish = r; signal = req.signal; }), { timeoutMs: 100 });
  const a = await review.invoke('a', input);
  await assert.rejects(review.invoke('a', { ...input, task: '另一个意见' }), /进行中/);
  const wait = review.invoke('a', { sub: 'wait', id: a.id });
  const done = await review.invoke('a', { sub: 'cancel', id: a.id });
  assert.equal(done.status, 'cancelled');
  assert.equal((await wait).status, 'cancelled');
  assert.ok(signal.aborted);
  finish(answer);
  await new Promise(r => setImmediate(r));
  assert.equal((await review.invoke('a', { sub: 'status', id: a.id })).status, 'cancelled');
  const b = await review.invoke('b', input);
  assert.equal((await review.invoke('b', { sub: 'wait', id: b.id })).status, 'timeout');
});

coding('复核材料和回执中的中文全角等号不能让明确的口令字段漏过，普通等式原样提供', async t => {
  const {findSecret, assertPlanFree} = require('../core/secret-guard');
  const blocked = '密码＝这里仅代表无关的私密数据';
  const work = '窗口重开等待＝335ms，延迟清理＝250ms。';
  const calls=[];
  const review=fixture(t,async ({task})=>{calls.push(task);return {...answer,content:blocked};});
  for (const sep of ['=',':','：','＝']) {
    assert.equal(findSecret(blocked.replace('＝',sep)),'密码');
    await assert.rejects(review.invoke('a',{ ...input, task:work+'\n'+blocked.replace('＝',sep) }),/密钥/);
  }
  assert.equal(calls.length,0);
  assert.throws(()=>assertPlanFree({goal:blocked,members:[]}),/密钥/);
  assert.equal(findSecret(work),null);
  const {id}=await review.invoke('a',{...input,task:work});
  const result=await review.invoke('a',{sub:'wait',id});
  assert.deepEqual(calls,[work]);
  assert.equal(result.status,'failed');
  assert.ok(!result.answer && !JSON.stringify(result).includes(blocked));
});

coding('授权前就拒绝目录外模型、超长材料与密钥，普通模型清单和材料不串用', async t => {
  let count = 0;
  const review = fixture(t, () => { count++; });
  // Format-only negative cases, with no key material in the repository or in the test.
  const sample = type => ['-----BEGIN ' + type + '-----', 'A'.repeat(64), '-----END ' + type + '-----'].join('\n');
  for (const patch of [{ task: '' }, { task: 'x'.repeat(24001) }, { model: 'other' },
    ...['PRIVATE KEY', 'RSA PRIVATE KEY'].map(type => ({ task: sample(type) }))]) {
    await assert.rejects(review.invoke('a', { ...input, ...patch }));
  }
  assert.equal(count, 0);
});

coding('使用当前公司本机反代，发送一次、禁止重定向、不带工具和历史，不建侧栏，不持久化复核内容', async t => {
  const h = harness(t);
  const proxy = require('../core/company-model-proxy');
  const client = require('../core/feature-runtime/client');
  const original = client.deps.fetchImpl;
  const snapshot = [];
  proxy.noteLiveEndpoint(h.dir, { port: 24522, key: 'k'.repeat(48) });
  t.after(() => { client.configure({ fetchImpl: original }); proxy.noteLiveEndpoint(h.dir, null); });
  client.configure({ fetchImpl: async (url, req) => {
    snapshot.push({ url, body: JSON.parse(req.body), redirect: req.redirect });
    return Response.json({ model: flash, choices: [{ finish_reason: 'stop', message: { content: answer.content } }] });
  } });
  const s = h.add('peer-user', { kind: 'codex', companyRoute: 'proxy' });
  const catalog = await h.hub.invoke(s.id, 'peer', { sub: 'models' });
  assert.ok(catalog.models.includes(flash));
  const { id } = await h.hub.invoke(s.id, 'peer', { ...input, source: 'own', baseURL: 'https://example.invalid' });
  const result = await h.hub.invoke(s.id, 'peer', { sub: 'wait', id });
  assert.equal(result.status, 'done', result.message);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].url, 'http://127.0.0.1:24522/v1/chat/completions');
  assert.equal(snapshot[0].redirect, 'error');
  assert.equal(snapshot[0].body.messages.length, 2);
  const [role, material] = snapshot[0].body.messages;
  assert.equal(role.role, 'system');
  assert.equal(material.role, 'user');
  assert.match(role.content, /不能执行.*调用工具/);
  assert.match(role.content, /全部条件.*无可选项.*旧状态.*断言/);
  assert.equal(role.content.includes(task), false);
  assert.equal(snapshot[0].body.messages[1].content, task);
  assert.equal(snapshot[0].body.tools, undefined);
  assert.equal(h.sessions.size, 1);
  assert.equal(h.created(), 0);
});

coding('CodeAgent、固定号和自动号各自查目录，优先提示另一家可用模型，无法固定不换号', async t => {
  const h = harness(t);
  const { routeOf } = require('../core/hub-cli/coding-peer');
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  const menu = ids => ({ models: ids.map(id => ({ id })) });
  catalog.writeCache(h.dir, { schema: 1, accounts: {
    personal: menu([glm]), aaaaaa1: menu([flash]), bbbbbb2: menu([glm, 'GLM-5.3', flash]),
  } });
  assert.deepEqual(routeOf({ kind: 'codeagent' }, h.dir).models, [glm]);
  const native = routeOf({ kind: 'codeagent-resume', codeagentPoolAccount: 'aaaaaa1' }, h.dir);
  assert.deepEqual(native.models, [flash]);
  assert.equal(native.account, 'aaaaaa1');
  assert.throws(() => routeOf({ kind: 'codex', companyProxyAccount: 'bad/pin' }, h.dir), /原账号/);
  assert.deepEqual(routeOf({ kind: 'claude', companyProxyAccount: 'aaaaaa1' }, h.dir).models, [flash]);
  const s = h.add('peer-choice', { kind: 'codeagent', codeagentPoolAccount: 'bbbbbb2', codeagentActualModel: glm });
  const result = await h.hub.invoke(s.id, 'peer', { sub: 'models' });
  assert.equal(result.current, glm);
  assert.equal(result.suggested, flash);
  assert.doesNotMatch(JSON.stringify(result), /aaaaaa1|bbbbbb2|personal/);
});

coding('固定账号没有目录时不能把另一账号独有的型号列为可选；自动号仍能使用完整目录', async t => {
  const h = harness(t);
  const { routeOf } = require('../core/hub-cli/coding-peer');
  const catalog = require('../core/company-proxy/model-catalog.cjs');
  const extra = 'GLM-5.3-CodeAgent-Auto';
  catalog.writeCache(h.dir, { schema:1, accounts:{
    aaaaaa1:{models:[{id:extra},{id:flash}]}, bbbbbb2:{models:[]},
  }});
  for (const s of [
    {kind:'codeagent',codeagentActualModel:flash},
    {kind:'deepseek-acp',companyRoute:'proxy',companyProxyAccount:'bbbbbb2',fixedModel:flash},
  ]) {
    const calls=[];
    const api = createPeer({dataDir:h.dir, getSession:()=>s, run:async input=>{calls.push(input);return answer;}});
    t.after(()=>api.stop());
    const result = await api.invoke('a',{sub:'models'});
    assert.deepEqual(result.models,[flash]);
    assert.match(result.note,/内置候选/);
    assert.notEqual(result.suggested, extra);
    await assert.rejects(api.invoke('a',{sub:'run',model:extra,task}),/没有发送|未发送/);
    assert.equal(calls.length,0);
  }
  assert.ok(routeOf({kind:'codex',companyRoute:'proxy'},h.dir).models.includes(extra));
  catalog.writeCache(h.dir,{schema:1, accounts:{personal:{models:[{id:extra}]}}});
  assert.deepEqual(routeOf({kind:'codeagent'},h.dir).models,[extra]);
});

coding('本机卡片回执与所选不符，不能让刚才的答题者复核自己，换型后也不能用上轮回执', async t => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
  const file = path.join(os.tmpdir(), 'model-check-' + require('node:crypto').randomUUID() + '.jsonl');
  const chosen = 'GLM-5.3-CodeAgent-Auto';
  const session = { kind: 'codeagent', codeagentRunMode: 'serve', currentModel: { id: chosen }, fixedModel: chosen };
  const stamp = Date.now();
  fs.writeFileSync(file, JSON.stringify({ type:'assistant', timestamp:new Date(stamp).toISOString(),
    message:{role:'assistant', model:flash, content:[{type:'text',text:'复核同一项目的启动流程'}]} })+'\n', {flag:'wx'});
  t.after(() => fs.unlinkSync(file));
  const { cardAnswerFields } = require('../core/session-actual-model');
  Object.assign(session, await cardAnswerFields(session, {locateTranscript:()=>file}, {startedAt:stamp}));
  assert.equal(session.actualModel.id, flash);
  assert.equal(session.codeagentActualModel, undefined);
  const sent = [], request = {sub:'run',other:true,task,seconds:1};
  const route = { source:'company',models:[chosen,flash] };
  const review = fixture(t, async r => {sent.push(r.model);return {...answer,model:r.model};}, {
    getSession:()=>session,resolve:()=>route,
  });
  const menu = await review.invoke('b', {sub:'models'});
  assert.notEqual(menu.suggested, flash);
  assert.equal(menu.current, chosen);
  assert.equal(menu.actualModel, flash);
  assert.match(menu.note,/实际/);
  await assert.rejects(review.invoke('b',request),/不同模型/);
  assert.deepEqual(sent,[]);
  route.models.push(glm);
  assert.equal((await review.invoke('b',request)).actualModel, glm);
  assert.deepEqual(sent,[glm]);
  assert.equal((await review.invoke('b',{...input,seconds:1})).actualModel, flash, '用户明确点名仍按原意');
  assert.deepEqual(sent,[glm,flash]);
  // 新选项与前次回答不同。旧的卡片及启动缓存均不能覆盖切换。
  session.currentModel = {id:glm};
  session.fixedModel = glm;
  session.codeagentActualModel = flash;
  const after = await review.invoke('b', {sub:'models'});
  assert.equal(after.current, glm);
  assert.equal(after.actualModel, undefined);
  assert.equal(after.suggested, flash);
});

coding('终端保留点名模型，回执不符时不能让所选或实际型号充当另一款', async t => {
  const chosen = 'GLM-5.3-CodeAgent-Auto';
  const session = { kind:'codeagent', currentModel:{id:chosen}, fixedModel:chosen,
    codeagentActualModel:flash, modelSwitchMismatch:{requested:chosen,actual:flash,at:Date.now()} };
  let called = 0;
  const review = fixture(t, async () => { called++; return answer; }, {
    getSession:()=>session, resolve:()=>({source:'company',models:[chosen,flash]}) });
  const menu = await review.invoke('b',{sub:'models'});
  assert.equal(menu.current,chosen);
  assert.equal(menu.actualModel,flash);
  assert.equal(menu.suggested,undefined);
  await assert.rejects(review.invoke('b',{sub:'run',other:true,task}),/不同模型/);
  assert.equal(called,0);
  session.modelSwitchMismatch=null;
  session.codeagentActualModel='Glm-5.3';
  assert.equal((await review.invoke('b',{sub:'models'})).suggested,flash);
});

coding('卡片选择和实际名称可对回同型号时，正常推荐另一款并且不提示换型', async t => {
  const chosen = 'GLM-5.3-CodeAgent-Auto';
  const session = {kind:'codeagent-resume',codeagentRunMode:'serve',currentModel:{id:chosen},
    codeagentActualModel:flash,actualModel:{id:'Glm-5.3',launchModel:chosen,card:true}};
  const review = fixture(t, ()=> assert.fail('查目录不提交'), {getSession:()=>session,
    resolve:()=>({source:'company',models:[chosen,flash]})});
  const menu = await review.invoke('b',{sub:'models'});
  assert.equal(menu.suggested,flash);
  assert.equal(menu.current,chosen);
  assert.doesNotMatch(menu.note,/实际|不一致/);
});

coding('模型菜单与本轮作答是别名时，不能推荐自己为另一种模型', async t => {
  const model = 'GLM-5.3-CodeAgent-Auto';
  const review = fixture(t, () => assert.fail('查目录没有复核请求'), {
    getSession: () => ({ kind: 'codeagent', codeagentActualModel: 'Glm-5.3' }),
    resolve: () => ({ source: 'company', models: [model] }),
  });
  const result = await review.invoke('a', { sub: 'models' });
  assert.equal(result.suggested, undefined);
  assert.deepEqual(result.models, [model]);
  assert.match(result.note, /只有当前模型/);
});

coding('没有点名时用另一个模型复核，同一来源优先另一家；只有同款、看不清当前模型时不发', async t => {
  const sent = [];
  const session = { kind: 'codex', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd',
    currentModel: { id: flash } };
  const route = { source: 'gateway', gatewayId: session.companyGatewayId, models: [flash, 'deepseek-v4.1-pro', glm] };
  const review = fixture(t, async r => { sent.push([r.route.gatewayId,r.model]); return { ...answer, model: r.model }; },
    { getSession: () => session, resolve: () => route });
  const request = { sub:'run', other:true, task };
  const started = await review.invoke('a', request);
  assert.equal((await review.invoke('a', { sub:'wait', id:started.id })).actualModel, glm);
  assert.equal((await review.invoke('a', request)).id, started.id);
  await assert.rejects(review.invoke('a', { ...request, model:flash }), /点名|二选一/);
  route.models = ['maas-deepseek-v4-1-flash-261017', 'dsv41'];
  await assert.rejects(review.invoke('a', request), /不同模型/);
  session.currentModel = null;
  route.models = [glm,flash];
  await assert.rejects(review.invoke('a', request), /不同模型/);
  assert.deepEqual(sent, [['src_1234abcd',glm]]);
});

coding('部门和免费 API 隔离，拒绝非对话模型、仅原生协议的来源，实际发给本会话的模型', async t => {
  const h = harness(t);
  const gw = require('../core/api-gateway');
  const proxy = require('../core/company-model-proxy');
  const client = require('../core/feature-runtime/client');
  const calls = [];
  const original = client.deps.fetchImpl;
  const source = 'src_1234abcd', target = gw.scope(h.dir, source);
  const config = { baseURL: gw.DEFAULT_BASE_URL, encryptedKey: 'fixture-only', models: [glm] };
  gw.writeRaw(h.dir, config);
  gw.writeRaw(target, { ...config, origin: 'ascend-free', models: [flash, 'text-embedding-3-large'],
    enabledModels: [flash, 'text-embedding-3-large', 'feature-only'], nonChatModels: [{ id: 'feature-only' }] });
  proxy.noteLiveEndpoint(h.dir, { port: 24532, key: 'k'.repeat(48) });
  t.after(() => { client.configure({ fetchImpl: original }); proxy.noteLiveEndpoint(h.dir, null); });
  client.configure({ fetchImpl: async (url, req) => {
    calls.push({ url, model: JSON.parse(req.body).model, key: new Headers(req.headers).get('authorization') });
    return Response.json({ model: flash, choices: [{ finish_reason: 'stop', message: { content: answer.content } }] });
  } });
  const opts = { kind: 'deepseek-acp', companyRoute: 'proxy', companyUpstream: 'gateway' };
  const dept = h.add('dept-peer', opts), free = h.add('free-peer', { ...opts, companyGatewayId: source });
  assert.deepEqual((await h.hub.invoke(dept.id, 'peer', { sub: 'models' })).models, [glm]);
  const res = await h.hub.invoke(free.id, 'peer', { sub: 'models' });
  assert.deepEqual(res.models, [flash]);
  assert.equal(res.source, 'gateway');
  await assert.rejects(h.hub.invoke(free.id, 'peer', { ...input, model: glm }), /精确/);
  const { id } = await h.hub.invoke(free.id, 'peer', { ...input, gatewayId: 'default', account: 'personal' });
  const done = await h.hub.invoke(free.id, 'peer', { sub: 'wait', id });
  assert.equal(done.status, 'done', done.message);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:24532/v1/chat/completions');
  assert.equal(calls[0].model, flash);
  assert.ok(calls[0].key.endsWith('__gw_' + source));
  gw.writeRaw(h.dir, { ...config, protocol: 'anthropic' });
  await assert.rejects(h.hub.invoke(dept.id, 'peer', { sub: 'models' }), /不支持/);
});

coding('主动关窗、休眠只撤本会话的复核，在等待的命令立即返回，其他会话仍可完成', async t => {
  let resolve, signal;
  const a = fixture(t, req => new Promise(done => {
    if (req.task === task) signal = req.signal;
    else resolve = done;
  }));
  const first = await a.invoke('a', input);
  const second = await a.invoke('b', { ...input, task: '另一份材料' });
  const job = a.invoke('a', { sub: 'wait', id: first.id });
  a.stopSession('a');
  assert.ok(signal.aborted);
  assert.equal((await job).status, 'cancelled');
  assert.deepEqual((await a.invoke('a', { sub: 'list' })).jobs, []);
  resolve(answer);
  assert.equal((await a.invoke('b', { sub: 'wait', id: second.id })).status, 'done');
});

coding('CodeAgent 终端 Auto 正常分流也排除所选和实际型号，不能让本轮答题者自审', async t => {
  const chosen='GLM-5.3-CodeAgent-Auto';
  const session = {kind:'codeagent', currentModel:{id:chosen}, fixedModel:chosen};
  const observation = require('../core/codeagent-models').observeModel(session, flash, {followActual:true});
  Object.assign(session, observation.fields);
  assert.ok(!observation.mismatch);
  const review = fixture(t, async () => assert.fail('不能自审'), {
    getSession:()=>session, resolve:()=>({source:'company',models:[chosen,flash]}) });
  const menu = await review.invoke('b',{sub:'models'});
  assert.equal(menu.current,chosen);
  assert.equal(menu.actualModel,flash);
  assert.equal(menu.suggested,undefined);
  await assert.rejects(review.invoke('b',{sub:'run',other:true,task}),/不同模型/);
  session.currentModel = {id:'GLM-5.2-Auto'};
  const next = await review.invoke('b',{sub:'models'});
  assert.equal(next.current,'GLM-5.2-Auto');
  assert.equal(next.actualModel,undefined);
});
