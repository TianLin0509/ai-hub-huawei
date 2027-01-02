'use strict';
// 假 ACP 宿主：每个请求的回复由测试控制（成功、失败、超时、迟到）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { DshCardHost, HostedAcpClient, acquireDshCardHost, shutdownDshCardHosts } = require('../core/dsh-card-host');
const { DshCardSession } = require('../core/dsh-card-session');
const ops = require('../core/dsh-session-ops');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('首次出现个人技能目录时沿用原宿主（启动配置已含该目录，由 DSH 热加载）；关闭入口才换宿主，旧会话保留',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dsh-skill-host-'));
  const env={USERPROFILE:root};
  const hosts=new Set();
  t.after(()=>{ for(const host of hosts)host.stop(); fs.rmSync(root,{recursive:true,force:true}); });
  const open=skillEnv=>{
    const host=acquireDshCardHost('personal-skill-test',{skillEnv,capacity:10});
    hosts.add(host);
    return host;
  };
  const original=open(env);
  fs.mkdirSync(path.join(root,'.dsh','skills'),{recursive:true});
  const withSkills=open(env);
  assert.equal(original,withSkills);
  assert.equal(open(env),withSkills);
  assert.notEqual(open(null),withSkills);
  assert.equal(original.stopped,false);
});

test('宿主关闭回收所有成员的工具且不重复释放',()=>{
  const host=new DshCardHost({scope:'stop-tools',index:0,tag:'stop-tools'});
  let disposed=0;
  const member={dropTools(){disposed++;}};
  host.members.set('one',member);
  host.members.set('alias',member);
  host.members.set('two',{...member});
  host.stop();
  host.stop();
  assert.equal(disposed,2);
  assert.equal(host.members.size,0);
});

class FakeAcp extends EventEmitter {
  constructor({ handlers = {}, capabilities = { loadSession: false, sessionCapabilities: { resume: {} } } } = {}) {
    super();
    this.calls = []; this.notifies = []; this.responses = [];
    this.incoming = new Set(); this.proc = { pid: 4321 }; this.closed = false;
    this.handlers = handlers; this.capabilities = capabilities; this.sessions = 0;
  }
  async start() { return { protocolVersion: 1, agentCapabilities: this.capabilities }; }
  request(method, params, timeoutMs) {
    this.calls.push([method, params, timeoutMs]);
    const handler = this.handlers[method];
    if (handler) return Promise.resolve().then(() => handler(params, this));
    if (method === 'session/new') return Promise.resolve({ sessionId: 'sid-' + (++this.sessions) });
    return Promise.resolve({});
  }
  notify(method, params) { this.notifies.push([method, params]); return Promise.resolve(); }
  respond(id, result, error) { this.responses.push({ id, result, error }); return Promise.resolve(); }
  close() { this.fail(new Error('closed')); }
  fail(error) { if (this.closed) return; this.closed = true; this.emit('disconnect', error); }
  closes() { return this.calls.filter(c => c[0] === 'session/close').map(c => c[1].sessionId); }
}

function newHost(fake = new FakeAcp(), extra = {}) {
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', createClient: () => fake, idleCloseMs: 10, ...extra });
  host.setLaunch({ command: 'x' });
  host.retain();
  return { host, fake };
}

async function strictMember(host, { resume } = {}) {
  const client = new HostedAcpClient(host, { strict: true });
  await client.start();
  if (resume) await client.request('session/resume', { sessionId: resume });
  else await client.request('session/new', {});
  return client;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test.beforeEach(() => ops._resetDshSessionOps());

test('取消后迟到的 MCP 批准不转发给共享宿主，原生审批仍能回复', async t => {
  const {host,fake}=newHost();
  t.after(()=>host.stop());
  const client=await strictMember(host);
  client.tools={dispose(){}};
  let request;
  client.on('request', msg=>{request=msg;});
  const approval=client.approveTool({title:'连接工具',kind:'execute'});
  await client.notify('session/cancel',{sessionId:client.sessionId});
  assert.equal(await approval,false);
  await client.respond(request.id,{outcome:{outcome:'selected',optionId:'allow'}});
  await client.respond('native',{});
  assert.deepEqual(fake.responses.map(r=>r.id),['native']);
});

test('空配置添加第一个 MCP 时原会话接回一次，消息只发送一次，权限不变', async t => {
  const {host,fake}=newHost(new FakeAcp({capabilities:{sessionCapabilities:{resume:{}},mcpCapabilities:{http:true}},
    handlers:{'session/prompt':()=>({stopReason:'end_turn'})}}));
  let added=false;
  const endpoint={type:'http',name:'fixture',url:'http://127.0.0.1:1',headers:[]};
  const session=cardSession(host,{managedByChannel:true,permissionPolicy:'ask',
    probeSessionTools:()=>added?()=>({connect:async()=>endpoint,refresh(){},dispose(){}}):null});
  t.after(()=>{session.kill();host.stop();});
  await session.start();
  const id=session.threadId;
  assert.equal(session.client.endpoint,undefined);
  added=true;
  await session.send('使用刚添加的工具');
  assert.equal(session.threadId,id);
  assert.equal(session.client.permissionPolicy,'ask');
  assert.deepEqual(fake.closes(),[id]);
  assert.deepEqual(fake.calls.filter(([m])=>m==='session/resume').map(([,p])=>p.mcpServers),[[endpoint]]);
  assert.equal(fake.calls.filter(([m])=>m==='session/prompt').length,1);
  assert.equal(session.promptQueue.records.length,0);
});

test('严格释放：发 close 前不解绑，close 失败保持原绑定，通知与权限请求仍送到原卡片', async () => {
  const fake = new FakeAcp({ handlers: { 'session/close': () => { throw new Error('session busy'); } } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const sid = a.sessionId;
  let boundDuringClose = null;
  fake.handlers['session/close'] = () => { boundDuringClose = host.members.get(sid) === a; throw new Error('session busy'); };
  const failures = [];
  a.on('close-failed', event => failures.push(event));
  await assert.rejects(a.release(), error => error.code === 'DSH_CLOSE_FAILED');
  assert.equal(boundDuringClose, true, 'close 发出时仍绑定');
  assert.equal(host.members.get(sid), a, '失败后保持原绑定');
  assert.equal(failures.length, 1);
  const seen = [];
  a.on('notification', m => seen.push(m)); a.on('request', m => seen.push(m));
  fake.emit('notification', { method: 'session/update', params: { sessionId: sid } });
  fake.emit('request', { id: 7, method: 'session/request_permission', params: { sessionId: sid } });
  assert.equal(seen.length, 2);
  assert.equal(fake.responses.filter(r => r.error?.message === 'Unknown session').length, 0, '权限请求不被自动回 Unknown session');
  host.stop();
});

test('严格释放成功才解绑；之后到达的权限请求才按 Unknown session 回绝', async () => {
  const { host, fake } = newHost();
  const a = await strictMember(host);
  const result = await a.release();
  assert.equal(result.closed, true);
  assert.equal(host.members.has(a.sessionId), false);
  fake.emit('request', { id: 8, method: 'session/request_permission', params: { sessionId: a.sessionId } });
  assert.equal(fake.responses.at(-1).error.message, 'Unknown session');
  host.stop();
});

test('每次交接都重新发 close：同一连接交回后再交接，第二次仍真的发出 close', async () => {
  const { host, fake } = newHost();
  const a = await strictMember(host);
  const sid = a.sessionId;
  await a.release();
  assert.deepEqual(fake.closes(), [sid]);
  assert.equal(await a.release().then(r => r.closed), true, '同一代号重复调用合并为已成功那次');
  assert.deepEqual(fake.closes(), [sid]);
  await a.request('session/resume', { sessionId: sid });
  await a.release();
  assert.deepEqual(fake.closes(), [sid, sid]);
  host.stop();
});

test('close 失败不被记住：再交接一次会重新发 close', async () => {
  let fail = true;
  const fake = new FakeAcp({ handlers: { 'session/close': () => { if (fail) throw new Error('busy'); return {}; } } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  await assert.rejects(a.release(), { code: 'DSH_CLOSE_FAILED' });
  fail = false;
  assert.equal((await a.release()).closed, true);
  assert.equal(fake.closes().length, 2);
  host.stop();
});

test('并发释放合并成一次 close；释放在途时接回同一会话立即以 DSH_SESSION_BUSY 拒绝', async () => {
  const gate = deferred();
  const fake = new FakeAcp({ handlers: { 'session/close': () => gate.promise } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const sid = a.sessionId;
  const first = host.closeSessionStrict(sid, a);
  const second = host.closeSessionStrict(sid, a);
  const b = new HostedAcpClient(host, { strict: true });
  await b.start();
  await assert.rejects(b.request('session/resume', { sessionId: sid }), { code: 'DSH_SESSION_BUSY' });
  assert.equal(host.members.get(sid), a, '被拒的接回没有抢走绑定');
  gate.resolve({});
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.closed && r2.closed, true);
  assert.equal(fake.closes().length, 1);
  await b.request('session/resume', { sessionId: sid });
  assert.equal(host.members.get(sid), b);
  host.stop();
});

test('close 超时：结果未知，期间不回滚重绑；迟到的确认到达后才解绑并放行接回', async () => {
  const gate = deferred();
  const fake = new FakeAcp({ handlers: { 'session/close': () => gate.promise } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const sid = a.sessionId;
  await assert.rejects(host.closeSessionStrict(sid, a, { timeoutMs: 30 }), e => e.code === 'DSH_CLOSE_TIMEOUT' && e.resultUnknown === true);
  assert.equal(host.members.get(sid), a, '结果未知时保持绑定');
  assert.deepEqual(ops.currentDshSessionOp(sid).unknown, true);
  const b = new HostedAcpClient(host, { strict: true });
  await b.start();
  await assert.rejects(b.request('session/resume', { sessionId: sid }), { code: 'DSH_CLOSE_PENDING' });
  // 结果未知期间再要释放：合并到在飞的那次，不再发第二个 close。
  const again = host.closeSessionStrict(sid, a, { timeoutMs: 500 });
  gate.resolve({});
  assert.equal((await again).closed, true);
  await wait(5);
  assert.equal(fake.closes().length, 1);
  assert.equal(host.members.has(sid), false);
  assert.equal(ops.currentDshSessionOp(sid), null);
  await b.request('session/resume', { sessionId: sid });
  assert.equal(host.members.get(sid), b);
  host.stop();
});

test('close 超时后迟到的是失败：保持原绑定并通知卡片', async () => {
  const gate = deferred();
  const fake = new FakeAcp({ handlers: { 'session/close': () => gate.promise } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const failures = [];
  a.on('close-failed', event => failures.push(event));
  await assert.rejects(host.closeSessionStrict(a.sessionId, a, { timeoutMs: 20 }), { code: 'DSH_CLOSE_TIMEOUT' });
  gate.reject(new Error('still writing'));
  await wait(10);
  assert.equal(host.members.get(a.sessionId), a);
  assert.equal(failures.length, 1);
  assert.equal(ops.currentDshSessionOp(a.sessionId), null, '迟到结果落定后登记释放，可以重试');
  host.stop();
});

test('宿主在 close 途中崩溃：会话随进程释放，按已停处理', async () => {
  const gate = deferred();
  const fake = new FakeAcp({ handlers: { 'session/close': () => gate.promise } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const pending = host.closeSessionStrict(a.sessionId, a);
  fake.fail(new Error('crash'));
  gate.reject(Object.assign(new Error('ACP 连接已断开'), { uncertain: true }));
  const result = await pending;
  assert.equal(result.closed, true);
  assert.equal(result.hostGone, true);
  host.stop();
});

test('邻居会话不受影响：A 释放失败、超时都不打断同宿主上的 B', async () => {
  const gate = deferred();
  const fake = new FakeAcp({ handlers: { 'session/close': params => (params.sessionId === 'sid-1' ? gate.promise : {}) } });
  const { host } = newHost(fake);
  const a = await strictMember(host);
  const b = await strictMember(host);
  let bLost = false;
  const bSeen = [];
  b.on('disconnect', () => { bLost = true; });
  b.on('notification', m => bSeen.push(m));
  await assert.rejects(host.closeSessionStrict(a.sessionId, a, { timeoutMs: 20 }), { code: 'DSH_CLOSE_TIMEOUT' });
  fake.emit('notification', { method: 'session/update', params: { sessionId: b.sessionId, n: 1 } });
  assert.equal(bSeen.length, 1);
  assert.equal(bLost, false);
  assert.equal(fake.closed, false, '共享宿主没有被结束');
  assert.deepEqual(fake.closes(), [a.sessionId]);
  gate.resolve({});
  host.stop();
});

test('宿主重建 single-flight：崩溃后多个会话同时接回只起一个新进程', async () => {
  const made = [];
  const host = new DshCardHost({ scope: 's', index: 0, tag: 't', idleCloseMs: 10, createClient: () => { const f = new FakeAcp(); made.push(f); return f; } });
  host.setLaunch({ command: 'x' });
  host.retain();
  await host.ensure();
  made[0].fail(new Error('crash'));
  await Promise.all([host.ensure(), host.ensure(), host.ensure()]);
  assert.equal(made.length, 2);
  host.stop();
});

test('首次安装市场技能后新卡片不复用缺目录的进程，旧卡片不受影响', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-market-pool-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const acquire = () => acquireDshCardHost('test-market-pool', { dataDir });
  const before = acquire();
  t.after(() => before.stop());
  fs.mkdirSync(require('../core/skill-plaza/dsh-target').dshSkillRoot(dataDir), { recursive: true });
  const after = acquire();
  t.after(() => after.stop());
  assert.notEqual(after, before);
  assert.notEqual(after.tag, before.tag);
  assert.equal(before.stopped, false);
  assert.equal(acquire(), after);
  const assistant = acquireDshCardHost('test-market-pool', { dataDir, assistantSessionId: 'assistant-1' });
  t.after(() => assistant.stop());
  assert.notEqual(assistant, after);
  assert.notEqual(assistant, before);
  assert.equal(acquire(), after);
});

test('宿主空闲退出后交回：重新 acquire 拿到新宿主，旧宿主对象不再复用', async () => {
  const first = acquireDshCardHost('idle-scope', { createClient: () => new FakeAcp(), idleCloseMs: 5 });
  first.setLaunch({ command: 'x' });
  await first.ensure();
  first.release();
  await wait(30);
  assert.equal(first.stopped, true);
  await assert.rejects(first.ensure(), /已结束/);
  const second = acquireDshCardHost('idle-scope', { createClient: () => new FakeAcp(), idleCloseMs: 5 });
  assert.notEqual(second, first);
  second.setLaunch({ command: 'x' });
  await second.ensure();
  const client = new HostedAcpClient(second, { strict: true });
  await client.start();
  await client.request('session/resume', { sessionId: 'sid-old' });
  assert.equal(second.members.get('sid-old'), client);
  shutdownDshCardHosts();
});

test('冷启终端闸门：同一时刻只起一个', async () => {
  let running = 0, peak = 0;
  const job = () => ops.withDshTuiLaunchSlot(async () => { running++; peak = Math.max(peak, running); await wait(10); running--; });
  await Promise.all([job(), job(), job()]);
  assert.equal(peak, 1);
  assert.equal(ops.dshTuiLaunchesQueued(), 0);
});

test('会话级互斥：同一会话的 load 与 launch 不能同时进行，不同会话互不影响', async () => {
  const gate = deferred();
  const launch = ops.withDshSessionOp('x', 'launch', () => gate.promise);
  await assert.rejects(ops.withDshSessionOp('x', 'load', () => 1), { code: 'DSH_SESSION_BUSY' });
  assert.equal(await ops.withDshSessionOp('y', 'load', () => 2), 2);
  gate.resolve(3);
  assert.equal(await launch, 3);
  assert.equal(await ops.withDshSessionOp('x', 'load', () => 4), 4);
});

// ---- DshCardSession managedByChannel ----

function cardSession(host, extra = {}) {
  return new DshCardSession({ id: 'hub-' + Math.random().toString(16).slice(2), kind: 'deepseek-acp', cwd: os.tmpdir(), host,
    permissionPolicy: 'bypass', defaultMode: null, ...extra });
}

test('managedByChannel：宿主断开不自动恢复、不发 card-fallback，交给控制器', async () => {
  const { host, fake } = newHost();
  const session = cardSession(host, { managedByChannel: true });
  await session.start();
  const events = [];
  session.on('host-lost', e => events.push(['host-lost', e.error.message]));
  session.on('card-fallback', () => events.push(['card-fallback']));
  session.recover = () => events.push(['recover']);
  fake.fail(new Error('crash'));
  await wait(20);
  assert.deepEqual(events, [['host-lost', 'crash']]);
  session.kill();
  host.stop();
});

test('managedByChannel=false：宿主断开照旧自动恢复（旧卡片接力行为不变）', async () => {
  const { host, fake } = newHost();
  const session = cardSession(host);
  await session.start();
  let recovered = 0;
  session.recover = () => { recovered++; };
  fake.fail(new Error('crash'));
  await wait(20);
  assert.equal(recovered, 1);
  assert.equal(session.client.strict, false);
  session.kill();
  host.stop();
});

test('closeStrict：回合在跑先 session/cancel，等回合收尾再 close', async () => {
  const prompt = deferred();
  const fake = new FakeAcp({ handlers: { 'session/prompt': () => prompt.promise } });
  const { host } = newHost(fake);
  const session = cardSession(host, { managedByChannel: true });
  await session.start();
  session._send('写一首长诗').catch(() => {});
  await wait(5);
  assert.ok(session.active);
  const closing = session.closeStrict({ cancelSettleMs: 2000 });
  await wait(20);
  assert.deepEqual(fake.notifies.map(n => n[0]), ['session/cancel']);
  assert.deepEqual(fake.closes(), [], '回合没收尾前不发 close');
  prompt.resolve({ stopReason: 'cancelled' });
  const result = await closing;
  assert.equal(result.sourceConfirmedStopped, true);
  assert.equal(result.cancelled, true);
  assert.deepEqual(fake.closes(), [session.threadId]);
  session.kill();
  assert.equal(fake.closes().length, 1, '结束会话对象不再重复释放');
  host.stop();
});

test('closeStrict：取消后回合等不到收尾，回 DSH_TURN_UNSETTLED 且不发 close', async () => {
  const fake = new FakeAcp({ handlers: { 'session/prompt': () => new Promise(() => {}) } });
  const { host } = newHost(fake);
  const session = cardSession(host, { managedByChannel: true, cancelTimeoutMs: 60000 });
  await session.start();
  session._send('hi').catch(() => {});
  await wait(5);
  await assert.rejects(session.closeStrict({ cancelSettleMs: 50 }), e => e.code === 'DSH_TURN_UNSETTLED' && e.resultUnknown);
  assert.deepEqual(fake.closes(), []);
  session.kill();
  host.stop();
});

test('closeStrict 失败：卡片保持连接，close-failed 转给会话', async () => {
  const fake = new FakeAcp({ handlers: { 'session/close': () => { throw new Error('locked'); } } });
  const { host } = newHost(fake);
  const session = cardSession(host, { managedByChannel: true });
  await session.start();
  const failed = [];
  session.on('close-failed', e => failed.push(e));
  await assert.rejects(session.closeStrict(), { code: 'DSH_CLOSE_FAILED' });
  assert.equal(failed.length, 1);
  assert.equal(session.runtime.connection, 'connected');
  assert.equal(host.members.get(session.threadId), session.client);
  session.kill();
  host.stop();
});

test('终端日志读失败时不隐藏旧卡片历史，并报 history-degraded', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-struct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'events.jsonl');
  fs.mkdirSync(log); // 目录：stat 成功、读取失败
  const { host } = newHost();
  const session = cardSession(host, { managedByChannel: true, terminalLog: log });
  const events = [];
  session.on('history-degraded', e => events.push(e));
  session.loadHistory();
  assert.equal(session.coveredBefore, undefined);
  assert.deepEqual(session.importedCards, []);
  assert.equal(events.length, 1);
  session.history.set('t1', { id: 't1', status: 'completed', hubStartedAt: 1, items: [] });
  assert.equal(session.withVisibleHistory(() => session.history.size), 1);
  host.stop();
});

for (const resume of [false,true]) test('新版已握手但'+(resume?'恢复':'新建')+'失败，完整安装重新连接且不发送消息',async t=>{
  const bad = new FakeAcp({handlers:{[resume?'session/resume':'session/new']:()=>{throw Error('no session')}}});
  const good = new FakeAcp(),starts=[];
  const host=new DshCardHost({scope:'version-test',index:0,tag:'v',createClient(o){
    starts.push(o.command);return o.command==='new'?bad:good;
  }});
  host.retain();
  host.setLaunch({command:'new',dshFallback:()=>({command:'old',dshVersionLabel:{version:'0.2.1-rc.2',fallback:true}})});
  const session=cardSession(host,{managedByChannel:true,...resume?{resumeId:'sid-existing'}:{}});
  t.after(()=>{session.kill();host.stop()});
  await session.start();
  assert.deepEqual(starts,['new','old']);
  assert.equal(session.runtime.connection,'connected');
  assert.equal(session.threadId,resume?'sid-existing':'sid-1');
  assert.equal(session.capabilities.dshVersionLabel.fallback,true);
  assert.equal(bad.closed,true);
  assert.equal(good.calls.filter(([m])=>m==='session/new').length,resume?0:1);
  assert.equal([...good.calls,...bad.calls].some(([m])=>m==='session/prompt'),false);
});

for (const strict of [true, false]) test('新版恢复时'+(strict?'关闭也失败':'退出')+'，只由启动流程接回一次', async t => {
  const bad = new FakeAcp({ handlers: {
    'session/resume': (_, client) => {
      if (!strict) client.fail(new Error('process exited'));
      throw new Error('resume failed');
    },
    'session/close': () => { throw new Error('close failed'); },
  } });
  const good = new FakeAcp(), starts = [];
  const host = new DshCardHost({scope:'failed-resume',index:0,tag:'v',createClient(options) {
    starts.push(options.command);
    return options.command === 'new' ? bad : good;
  }});
  host.retain();
  host.setLaunch({command:'new',dshFallback:()=>({command:'old'})});
  const session = cardSession(host, {managedByChannel:strict,resumeId:'resume-test'});
  t.after(()=>{session.kill();host.stop()});
  let recoveries = 0;
  session.recover = () => { recoveries++; };
  session.on('host-lost', () => { recoveries++; });
  await session.start();
  await wait(15);
  assert.equal(recoveries,0);
  assert.deepEqual(starts,['new','old']);
  assert.equal(bad.closed,true);
  assert.equal(host.members.get('resume-test'),session.client);
  assert.equal(good.calls.filter(([m])=>m==='session/resume').length,1);
});
