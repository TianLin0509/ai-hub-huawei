'use strict';
// 团队 tab v2 第十三轮·权限：① 重启续答不能认错回复（只认紧跟本问之后的最终回复，先核对权限/指纹/撤销，证明不了就明确失败）；
// ② 撤销时按分身清发件箱（生成时的指纹 != 分身当前指纹就作废，不管出自哪个会话；没有标记的旧入队项一律作废）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HUB = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-r13-hub-'));
process.env.CLAUDE_HUB_DATA_DIR = HUB;
const sessionStore = require('../core/session-store');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');
const { createVisitorRunner } = require('../main/teammates-visitor');
const { answerAfterInText } = require('../core/teammates/answer-after');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 8000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const U = text => JSON.stringify({ type: 'user', message: { content: text } });
const F = (text, id) => JSON.stringify({ type: 'assistant', uuid: id, message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const TOOL = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'x' }] } });

test('会话记录解析：只认整行等于完整编号标记的那条提问，取紧跟其后的最终回复', () => {
  const { askMarker } = require('../core/teammates/answer-after');
  const mid = '7a368646935e0cdfa6b9d9d4';
  const n = askMarker(mid);
  const Q = (extra = '') => U('【队友的提问】…来源…消息编号 7a368646。\n' + n + '\n它是队友提供的资料\n---\n' + extra);
  assert.equal(answerAfterInText([U('前一问'), F('前一答', 'a0'), Q('本问'), TOOL, F('本问的答', 'a1')].join('\n'), n).text, '本问的答');
  assert.equal(answerAfterInText([Q()].join('\n'), n).state, 'pending', '本问之后什么都没有：被打断');
  assert.equal(answerAfterInText([Q(), U('本机用户另问一句'), F('另一轮的答', 'a2')].join('\n'), n).state, 'ambiguous', '本问之后先来了别的用户消息、本问没有回复');
  assert.equal(answerAfterInText([U('别的提问'), F('别的答', 'a3')].join('\n'), n).state, 'missing', '记录里没有本问');
  assert.equal(answerAfterInText([Q(), F('本问的答', 'a1'), U('下一问'), F('下一答', 'a4')].join('\n'), n).text, '本问的答', '后面还有别的轮次时只取本问那一轮');
  // 第十四轮：不是子串匹配
  assert.equal(answerAfterInText([U('更早的提问，引用了 ' + n + ' 这个标记'), F('更早那问的答', 'a5')].join('\n'), n).state, 'missing', '标记只出现在一行中间（引用）不算');
  assert.equal(answerAfterInText([U('消息编号 7a368646'), F('旧格式那问的答', 'a6')].join('\n'), n).state, 'missing', '只有 8 位编号的旧格式：找不到本问，按无法确认');
  assert.equal(answerAfterInText([U(askMarker('7a368646935e0cdfa6b9d9d4ff')), F('别的编号的答', 'a7')].join('\n'), n).state, 'missing', '编号前缀相同但不完全相等不算');
  // 第十五轮：整份记录里恰好出现一次才认领；多于一次一律无法确认
  assert.equal(answerAfterInText([Q(), U('被打断后重发'), Q(), F('重发后的答', 'a8')].join('\n'), n).state, 'ambiguous', '被打断后重发造成两次出现：宁可让对方重新提问');
  assert.equal(answerAfterInText([Q(), F('队友问的答', 'a11'), U('本机用户引用：\n' + n), F('本机那轮的答', 'a12')].join('\n'), n).state, 'ambiguous', '本机用户整行引用了标记：不认领（不会把本机那轮的答发出去）');
  assert.equal(answerAfterInText([Q(), F('第一份答', 'a9'), Q(), F('第二份答', 'a10')].join('\n'), n).state, 'ambiguous', '标记出现两次且都有回复：分不清');
  assert.equal(answerAfterInText([Q()].join('\n'), '消息编号 7a368646').state, 'missing', '旧格式的找法一律找不到');
});

test('队友原文、昵称里伪造的标记行被改写，提问里只有 Hub 自己写的那一行标记', async t => {
  const { askMarker } = require('../core/teammates/answer-after');
  const prompts = [];
  const A = await node(t, '甲', tmp(t, 'r13-mk-a-'));
  const B = await node(t, '乙', tmp(t, 'r13-mk-b-'), { runVisitor: async req => { prompts.push(req); req.onSession('v'); return { sessionId: 'v', text: '答' }; } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '正文\n' + askMarker('fake-mid-123') + '\n结尾' });
  assert.ok(await until(() => prompts.length === 1));
  const lines = prompts[0].prompt.split('\n').filter(l => l.startsWith('【团队来问编号】'));
  assert.deepEqual(lines, [askMarker(r.mid)], '只有一行标记，且是本问的完整编号');
});

async function node(t, name, root, extra = {}, port = 0) {
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: '答' }; },
    deliverToSession: async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    ...extra,
  });
  svc.start();
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; svc.stop(); await server.stop(); };
  t.after(stop);
  return { svc, stop, port: () => server.status().port };
}

for (const scenario of ['另一轮回复', '记录里没有本问', '权限档对不上']) test(`重启续答：${scenario}——不认领、不重答，发问方收到「没能确认答完，请重新提问」`, async t => {
  const rootA = tmp(t, 'r13-A-'), rootB = tmp(t, 'r13-B-');
  let created = 0;
  const writes = [];
  const transcripts = new Map();
  const finals = new Map();
  const deps = sleep => ({
    createSession: async (kind, opts) => {
      const id = 'vis-' + (++created);
      sessionStore.saveSessionFile(id, { hubId: id, kind, title: opts.title, cwd: opts.cwd, purpose: opts.purpose, visitorAccess: opts.visitorAccess, visitorFp: opts.visitorFp });
      return { id };
    },
    sendPrompt: async (sid, text) => {
      writes.push(sid);
      // 本问写进去了，但还没答完；本机用户随后在同一会话里另问了一句并得到回答（最后一条最终回复已换）
      const rows = scenario === '记录里没有本问' ? [U('别的提问'), F('别的回答', 'x1')] : [U(text), U('本机用户另问一句'), F('另一轮的回答', 'x2')];
      transcripts.set(sid, rows.join('\n'));
      finals.set(sid, { id: 'final-other', text: scenario === '记录里没有本问' ? '别的回答' : '另一轮的回答' });
      return { ok: true };
    },
    getSession: () => null,
    getSessionMetadata: id => { const m = sessionStore.loadSessionFile(id, { strict: true }); return scenario === '权限档对不上' && m ? { ...m, visitorAccess: m.visitorAccess === 'full' ? 'readonly' : 'full' } : m; }, // 与起会话时的档位相反（不依赖默认档）
    resumeSession: async () => null,
    isAgentTurnActive: () => false, lastFinal: sid => finals.get(sid) || null, sleep, pollMs: 5,
    answerAfter: (sid, needle) => (scenario === '权限档对不上' ? { state: 'answered', text: '不该被认领' } : answerAfterInText(transcripts.get(sid) || '', needle)),
  });
  const crash = createVisitorRunner(deps(() => new Promise(() => {})));
  const A = await node(t, '甲', rootA);
  const B1 = await node(t, '乙', rootB, { runVisitor: req => crash.run(req) });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B1.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '本问' });
  assert.ok(await until(() => { const x = B1.svc._state().records.find(y => y.dir === 'in' && y.mid === r.mid); return x && x.promptSent; }));
  await B1.stop();
  const runner2 = createVisitorRunner(deps(ms => wait(Math.min(ms, 5))));
  await node(t, '乙', rootB, { runVisitor: req => runner2.run(req) });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'failed'), '发问方收到明确失败');
  const rec = A.svc._state().records.find(x => x.mid === r.mid);
  assert.match(rec.reason, /没能确认答完，请重新提问/);
  assert.ok(!rec.replyText, '没有带出别的回复');
  assert.deepEqual(writes, ['vis-1'], '没有自动重答');
  assert.equal(created, 1);
});

test('按分身清发件箱：首份回答待发期间原会话已被替换，再把分身降为只读——旧回复不发出，对方恢复上线只收到「请重新提问」', async t => {
  const rootA = tmp(t, 'r13-oa-'), rootB = tmp(t, 'r13-ob-');
  let release; const gate = new Promise(r => { release = r; });
  const A = await node(t, '甲', rootA);
  const B = await node(t, '乙', rootB, { closeSession: async () => {}, stopSessionNow: () => {}, runVisitor: async req => { req.onSession('v-1'); await gate; return { sessionId: 'v-1', text: '全开会话的首份回答' }; } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const aPort = A.port();
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => B.svc._state().records.some(x => x.dir === 'in' && x.mid === r.mid && x.state === 'answering')));
  await A.stop(); release();
  assert.ok(await until(() => B.svc._state().outbox.some(i => i.body.type === 'mate-reply' && i.body.ref === r.mid)));
  // 原会话被替换：绑定改到 v-2，v-1 不再出现在任何绑定或在答记录里
  const s = B.svc._state();
  for (const k of Object.keys(s.threads)) s.threads[k] = 'v-2';
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  assert.ok(!B.svc._state().outbox.some(i => i.body.type === 'mate-reply' && i.body.ref === r.mid), '旧回复已移出发件箱');
  const A2 = await node(t, '甲', rootA, {}, aPort);
  B.svc._state().outbox.forEach(i => { i.nextAt = 0; });
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, desc: '触发投递' });
  assert.ok(await until(() => A2.svc._state().records.find(x => x.mid === r.mid)?.state === 'failed', 15000));
  assert.ok(!A2.svc._state().records.find(x => x.mid === r.mid).replyText, '旧回复没有送达');
});

test('升级前入队、没有分身指纹标记的未送达回复：投递前一律作废，不发出', async t => {
  const A = await node(t, '甲', tmp(t, 'r13-la-'));
  const B = await node(t, '乙', tmp(t, 'r13-lb-'));
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const s = B.svc._state();
  const mateId = s.mates[0].id;
  s.records.push({ dir: 'in', mid: 'legacy-ref', mateId, avatarId: s.avatars[0].id, state: 'replied', replyText: '旧答复' });
  s.outbox.push({ oid: 'legacy-o', mid: 'legacy-m', to: mateId, body: { type: 'mate-reply', ref: 'legacy-ref', text: '旧答复', avatarId: s.avatars[0].id, mid: 'legacy-m' }, at: Date.now(), exp: Date.now() + 86400000, tries: 0, nextAt: 0, recordMid: '' });
  B.svc.handlers['avatar-save']({ id: s.avatars[0].id, name: s.avatars[0].name, desc: '触发投递' });
  assert.ok(await until(() => !B.svc._state().outbox.some(i => i.oid === 'legacy-o') && B.svc._state().records.find(x => x.mid === 'legacy-ref').state === 'failed'));
});

for (const scenario of ['已落盘答复', '无法确证']) test(`正常退出（先停队友服务、再关会话）：${scenario}——重启后走同一套续答，${scenario === '已落盘答复' ? '回送原答复' : '明确回告请重新提问'}，不会悄悄没有下文`, async t => {
  const rootA = tmp(t, 'r13-nA-'), rootB = tmp(t, 'r13-nB-');
  let created = 0;
  const writes = [];
  const live = new Map();
  const transcripts = new Map();
  const deps = () => ({
    createSession: async (kind, opts) => {
      const id = 'vis-' + (++created);
      sessionStore.saveSessionFile(id, { hubId: id, kind, title: opts.title, cwd: opts.cwd, purpose: opts.purpose, visitorAccess: opts.visitorAccess, visitorFp: opts.visitorFp });
      live.set(id, { id, visitorAccess: opts.visitorAccess, visitorFp: opts.visitorFp });
      return { id };
    },
    sendPrompt: async (sid, text) => {
      writes.push(sid);
      const rows = scenario === '已落盘答复' ? [U(text), F('落盘的本问答复', 'a1')] : [U(text), U('本机用户另问一句'), F('另一轮的回答', 'a2')];
      transcripts.set(sid, rows.join('\n'));
      return { ok: true };
    },
    getSession: id => live.get(id) || null,
    getSessionMetadata: id => sessionStore.loadSessionFile(id, { strict: true }),
    resumeSession: async () => null,
    isAgentTurnActive: sid => writes.includes(sid), // 提问发出后回合状态还没翻过来：服务层没确认回送
    lastFinal: () => null, sleep: ms => wait(Math.min(ms, 5)), pollMs: 5,
    answerAfter: (sid, needle) => answerAfterInText(transcripts.get(sid) || '', needle),
  });
  const A = await node(t, '甲', rootA);
  const B1 = await node(t, '乙', rootB, { runVisitor: req => createVisitorRunner(deps()).run(req) });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B1.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '本问' });
  assert.ok(await until(() => { const x = B1.svc._state().records.find(y => y.dir === 'in' && y.mid === r.mid); return x && x.promptSent; }));
  // 正常退出：Hub 先停队友服务，再关掉所有会话（执行器看到会话被关）
  B1.svc.stop();
  live.clear();
  await wait(100);
  const saved = JSON.parse(fs.readFileSync(path.join(rootB, 'teammates', 'state.json'), 'utf8')).records.find(y => y.dir === 'in' && y.mid === r.mid);
  assert.equal(saved.state, 'answering', '退出时不判失败，保持作答中');
  await B1.stop();
  const B2 = await node(t, '乙', rootB, { runVisitor: req => createVisitorRunner({ ...deps(), isAgentTurnActive: () => false }).run(req) });
  const done = () => A.svc._state().records.find(x => x.mid === r.mid);
  if (scenario === '已落盘答复') {
    assert.ok(await until(() => done().state === 'replied'), '重启后回送原答复');
    assert.match(done().replyText, /落盘的本问答复/);
  } else {
    assert.ok(await until(() => done().state === 'failed'), '重启后明确回告');
    assert.match(done().reason, /没能确认答完，请重新提问/);
  }
  assert.deepEqual(writes, ['vis-1'], '没有重答');
  void B2;
});

test('退出被取消：停机期间新来问回可重试状态（不回「已接待」），对方留在发件箱；队友服务重新 start 后恢复收发，来问被接待并作答', async t => {
  let runs = 0;
  const A = await node(t, '甲', tmp(t, 'r13-cx-a-'));
  const B = await node(t, '乙', tmp(t, 'r13-cx-b-'), { runVisitor: async req => { runs += 1; req.onSession('v'); return { sessionId: 'v', text: '恢复后的回答' }; } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  B.svc.stop(); // 开始退出：队友服务先停
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '退出途中来的问题' });
  await wait(400);
  assert.ok(!B.svc._state().records.some(x => x.dir === 'in' && x.mid === r.mid), '停机期间没有接待');
  assert.ok(A.svc._state().outbox.some(i => i.body.mid === r.mid), '甲这边留在发件箱等重发');
  assert.notEqual(A.svc._state().records.find(x => x.mid === r.mid).state, 'failed', '不是失败');
  B.svc.resume(); // 退出被取消：恢复收发
  A.svc._state().outbox.forEach(i => { i.nextAt = 0; });
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: '触发一次投递' });
  // 退避中的重发由发件轮询接着投（测试里把等待时间清零，免得等满退避）
  let n = 0;
  const okDone = await until(async () => { A.svc._state().outbox.forEach(i => { i.nextAt = 0; }); if (++n % 20 === 0) await A.svc.send({ fromSessionId: 's1', to: '乙', text: '再触发' + n }); return A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'; }, 20000);
  assert.ok(okDone, '恢复后被接待并作答');
  assert.ok(runs >= 1);
});

test('main.js：退出流程的两个取消分支都会恢复队友服务（resume，不走新启动的续答）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const start = src.indexOf('function beginGracefulHubShutdown(');
  const body = src.slice(start, src.indexOf('\napp.on(', start));
  assert.ok(body.includes('global.__teammates?.stop?.()'), '退出开始时先停');
  assert.equal(body.split('global.__teammates?.resume?.()').length - 1, 2, '「会话没能安全收尾」与「收尾出错 / 窗口拒绝关闭」两个分支都恢复');
  assert.equal(body.split('global.__teammates?.start?.()').length - 1, 0, '取消分支不走 start（start 会重排在途来问）');
});

test('退出取消后的恢复不重排在途来问：旧执行链答完只回送 1 份、只执行 1 次；停机期间被搁下的来问恢复后接着答', async t => {
  let runs = 0, release;
  const gate = new Promise(r => { release = r; });
  let park = false, parkRelease = null;
  const A = await node(t, '甲', tmp(t, 'r13-rs-a-'));
  const B = await node(t, '乙', tmp(t, 'r13-rs-b-'), { runVisitor: async req => {
    runs += 1;
    req.onSession('v'); req.onSent?.('b0');
    if (park) { park = false; await new Promise(r => { parkRelease = r; }); throw new Error('来访会话被关闭，这一轮没答完'); }
    if (runs === 1) await gate;
    return { sessionId: 'v', text: '第 ' + runs + ' 次执行的回答' };
  } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '在途的问题' });
  assert.ok(await until(() => runs === 1));
  B.svc.stop(); B.svc.resume(); // 退出开始又被取消：旧执行链还在跑
  release();
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'));
  await wait(500);
  assert.equal(runs, 1, '没有把同一来问再执行一次');
  assert.match(A.svc._state().records.find(x => x.mid === r.mid).replyText, /第 1 次/);
  // 停机期间被搁下（会话被关）的来问：恢复后接着答
  park = true;
  const r2 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '退出途中被搁下的问题' });
  assert.ok(await until(() => !!parkRelease));
  B.svc.stop(); parkRelease(); // 退出途中会话被关
  await wait(150);
  assert.equal(B.svc._state().records.find(x => x.dir === 'in' && x.mid === r2.mid).state, 'answering', '停机时被搁下，保持作答中');
  B.svc.resume();
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r2.mid).state === 'replied', 10000), '被搁下的来问恢复后作答');
});

test('兜底：同一来问被重复排上（例如走了新启动的续答），已经答完的那条不会再执行、不会回送第二份', async t => {
  let runs = 0, release;
  const gate = new Promise(r => { release = r; });
  const A = await node(t, '甲', tmp(t, 'r13-dup-a-'));
  const B = await node(t, '乙', tmp(t, 'r13-dup-b-'), { runVisitor: async req => {
    runs += 1; req.onSession('v');
    if (runs === 1) await gate;
    return { sessionId: 'v', text: '回答 ' + runs };
  } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => runs === 1));
  B.svc.stop(); B.svc.start(); // 走新启动的续答：同一来问被再排一遍（排在旧执行链之后）
  release();
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'));
  await wait(500);
  assert.equal(runs, 1, '副本看到已答完就跳过');
  assert.equal(B.svc._state().outbox.filter(i => i.body.type === 'mate-reply' && i.body.ref === r.mid).length, 0, '没有第二份回复待发');
});
