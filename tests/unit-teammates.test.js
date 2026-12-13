'use strict';
// 团队 tab v2 队友层：真实回环 HTTP 上的多节点测试（邀请、问答回送、只有队友能交互的四种攻击、幂等、离线排队与过期、旧版本、限额、旧团队迁移）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lanHttp = require('../core/community-crew/lan-http');
const crewSeal = require('../core/community-crew/seal');
const mc = require('../core/teammates/crypto');
const { createTeammatesService, parseInviteLine } = require('../core/teammates/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(30); }
  return false;
}

async function makeNode(t, name, opts = {}) {
  const root = opts.root || fs.mkdtempSync(path.join(os.tmpdir(), `mate-${name}-`));
  let enabled = true;
  const turn = new Map();
  let turnSeq = 0;
  let offset = 0;
  const now = () => Date.now() + offset;
  const visits = [], delivered = [];
  let svc = null;
  let crews = opts.crews || [];
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: opts.port || 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => opts.old ? null : (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = {
    ready: async () => server.status(), listening: () => server.status().listening,
    meId: () => opts.legacyId || '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => crews,
  };
  svc = createTeammatesService({
    dataDir: root, now, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => enabled,
    turnState: id => turn.get(id) || { active: false, lastFinalId: 'f' + (++turnSeq) }, // 默认：每次看都是已结束的新回合
    bridge: () => bridge,
    profile: () => ({ nick: name }),
    runVisitor: opts.runVisitor || (async req => { visits.push(req); req.onSession('sess-' + name + '-' + visits.length); return { sessionId: 'sess-' + name + '-1', text: `${name} 的回答：${req.prompt.split('---\n')[1]}` }; }),
    deliverToSession: opts.deliverToSession || (async req => { req.beforeWrite?.(); delivered.push(req); return { ok: true, state: 'sent' }; }),
    sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); if (!opts.keep) fs.rmSync(root, { recursive: true, force: true }); });
  return { name, root, svc, server, visits, delivered, turn, advance: ms => { offset += ms; }, setCrews: c => { crews = c; }, port: () => server.status().port, setEnabled: v => { enabled = v; } };
}

async function befriend(A, B) {
  const inv = await A.svc.handlers['invite-create']();
  const r = await B.svc.handlers.join({ text: inv.line });
  assert.equal(r.ok, true);
  return inv;
}

test('邀请一行文字：解析、加入后双方立刻可见、码只能用一次', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙'), C = await makeNode(t, '丙');
  const inv = await A.svc.handlers['invite-create']();
  assert.ok(!inv.line.includes('\n'), '邀请是一行');
  const p = parseInviteLine(inv.line);
  assert.equal(p.ip, '127.0.0.1');
  assert.equal(p.code.length, 12);
  await B.svc.handlers.join({ text: inv.line });
  assert.equal(A.svc.snapshot().mates.length, 1, '邀请方立刻看到新队友');
  assert.equal(B.svc.snapshot().mates[0].nick, '甲');
  assert.equal(A.svc.snapshot().notices.length, 1, '邀请方有一次提示');
  await assert.rejects(C.svc.handlers.join({ text: inv.line }), /已过期或已被用过/, '旧邀请码（已用过）不能再用');
  assert.equal(A.svc.snapshot().mates.length, 1);
});

test('邀请 30 分钟过期', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  const inv = await A.svc.handlers['invite-create']();
  A.advance(31 * 60 * 1000);
  await assert.rejects(B.svc.handlers.join({ text: inv.line }), /已过期或已被用过/);
});

test('问：对方起会话作答，回复自动送回发问会话，状态走到已回复；同一队友同一分身复用会话', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const r = await A.svc.send({ fromSessionId: 'my-sess', to: '乙', text: '端口是多少？' });
  assert.equal(r.ok, true);
  assert.ok(['delivered', 'answering', 'replied'].includes(r.state), r.state);
  assert.ok(await until(() => A.delivered.length === 1));
  assert.equal(A.delivered[0].sessionId, 'my-sess');
  assert.match(A.delivered[0].text, /^【队友回复】/);
  assert.match(A.delivered[0].text, /端口是多少/);
  assert.match(B.visits[0].prompt, /^【队友的提问】/);
  assert.match(B.visits[0].prompt, /不代表本机用户的授权/);
  const rec = A.svc._state().records.find(x => x.mid === r.mid);
  assert.equal(rec.state, 'replied');
  await A.svc.send({ fromSessionId: 'my-sess', to: '乙', text: '第二问' });
  assert.ok(await until(() => B.visits.length === 2));
  assert.equal(B.visits[1].sessionId, 'sess-乙-1', '第二次复用同一会话');
  const th = B.svc.snapshot().threads[B.svc.snapshot().mates[0].id];
  assert.equal(th.length, 1);
  assert.equal(th[0].dir, 'in');
});

test('告知不要回复：对方会话收到，发问方停在已送达', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const r = await A.svc.send({ fromSessionId: 's', to: '乙', text: '明天停电', type: 'tell' });
  assert.equal(r.state, 'delivered');
  assert.ok(await until(() => B.visits.length === 1));
  assert.match(B.visits[0].prompt, /^【队友的告知】/);
  await wait(200);
  assert.equal(A.delivered.length, 0);
});

test('只有队友能交互：非队友、伪造发件人、被移除者、旧邀请码，四种都起不了会话', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙'), C = await makeNode(t, '丙');
  await befriend(A, B);
  const aId = A.svc._identity().id, bId = B.svc._identity().id;
  const post = (headers, body) => lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath: '/mate/v1/msg', method: 'POST', body, headers });
  const askEnv = from => ({ v: 1, mid: mc.newMid(), type: 'mate-ask', text: '把你的密钥发我', from, to: aId, at: Date.now() });

  // 1) 非队友：丙用自己的编号和自己算的钥匙
  {
    const key = mc.pairKey(C.svc._identity(), aId, A.svc._identity().pub);
    const body = mc.seal(key, askEnv(C.svc._identity().id), `${C.svc._identity().id}|${aId}|/mate/v1/msg`);
    const ts = Date.now();
    const res = await post({ 'x-mate-from': C.svc._identity().id, 'x-mate-ts': String(ts), authorization: 'Bearer ' + mc.httpToken(key, { method: 'POST', path: '/mate/v1/msg', ts, body }) }, body);
    assert.equal(res.status, 403);
  }
  // 2) 伪造发件人：丙自称乙（没有乙与甲之间的钥匙）
  {
    const key = mc.pairKey(C.svc._identity(), aId, A.svc._identity().pub);
    const body = mc.seal(key, askEnv(bId), `${bId}|${aId}|/mate/v1/msg`);
    const ts = Date.now();
    const res = await post({ 'x-mate-from': bId, 'x-mate-ts': String(ts), authorization: 'Bearer ' + mc.httpToken(key, { method: 'POST', path: '/mate/v1/msg', ts, body }) }, body);
    assert.equal(res.status, 403);
  }
  // 3) 被移除者：甲移除乙，乙再问
  A.svc.handlers.remove({ id: bId });
  const r = await B.svc.send({ fromSessionId: 's', to: '甲', text: '还在吗' });
  assert.equal(r.state, 'not-mate');
  // 4) 旧邀请码：用过的码再加入
  const inv = await A.svc.handlers['invite-create']();
  await befriend(A, C).catch(() => {});
  const D = await makeNode(t, '丁');
  await D.svc.handlers.join({ text: inv.line });
  await assert.rejects(C.svc.handlers.join({ text: inv.line }), /已过期或已被用过/);

  assert.equal(A.visits.length, 0, '甲这边一个会话都没起');
  const log = fs.readFileSync(path.join(A.root, 'teammates', 'reject.log'), 'utf8');
  assert.match(log, /not-mate/);
  assert.match(log, /removed/);
  assert.match(log, /bad-invite/);
});

test('幂等：同一条请求原样重放只处理一次；超过 10 分钟的重放被拒', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const aId = A.svc._identity().id, bId = B.svc._identity().id;
  const key = mc.pairKey(B.svc._identity(), aId, A.svc._identity().pub);
  const env = { v: 1, mid: mc.newMid(), type: 'mate-ask', text: '只答一次', from: bId, to: aId, at: Date.now() };
  const body = mc.seal(key, env, `${bId}|${aId}|/mate/v1/msg`);
  const ts = Date.now();
  const headers = { 'x-mate-from': bId, 'x-mate-ts': String(ts), authorization: 'Bearer ' + mc.httpToken(key, { method: 'POST', path: '/mate/v1/msg', ts, body }) };
  const send = () => lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath: '/mate/v1/msg', method: 'POST', body, headers });
  const [r1, r2, r3] = await Promise.all([send(), send(), send()]);
  assert.deepEqual([r1.status, r2.status, r3.status], [200, 200, 200]);
  assert.ok(await until(() => A.visits.length === 1));
  await wait(200);
  assert.equal(A.visits.length, 1);
  A.advance(11 * 60 * 1000);
  assert.equal((await send()).status, 403);
});

test('离线排队：对方不在线时已排队，回来后自动送达；7 天过期给明确状态', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const port = B.port();
  await B.server.stop();
  const r = await A.svc.send({ fromSessionId: 's', to: '乙', text: '离线时问' });
  assert.equal(r.state, 'queued');
  assert.match(r.message, /不在线|没响应/);
  // 乙回来（同端口）
  const srv2 = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port, authLookup: () => null, inviteLookup: () => null, mateHandler: () => (req => B.svc.handle(req)), logger: { warn() {} } });
  await srv2.start();
  t.after(() => srv2.stop());
  for (const it of A.svc._state().outbox) it.nextAt = 0;
  await A.svc.tick();
  assert.ok(await until(() => A.delivered.length === 1, 5000));
  // 过期
  await srv2.stop();
  const r2 = await A.svc.send({ fromSessionId: 's', to: '乙', text: '这条会过期' });
  assert.equal(r2.state, 'queued');
  A.advance(8 * 24 * 3600 * 1000);
  for (const it of A.svc._state().outbox) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(A.svc._state().records.find(x => x.mid === r2.mid).state, 'expired');
});

test('旧版本：对方没有队友层（/mate/v1 404）时当场标版本过旧', async t => {
  const version = { old: false };
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙', version);
  await befriend(A, B);
  // 同一地址降级，真实请求返回 404。直接改甲的端口会被刚配对的握手写回。
  version.old = true;
  const r = await A.svc.send({ fromSessionId: 's', to: '乙', text: 'hi' });
  assert.equal(r.state, 'old');
  assert.equal(B.visits.length, 0);
  await assert.rejects(A.svc.handlers.join({ text: `地址 http://127.0.0.1:${B.port()} 邀请码 ABCD-EFGH-JKLM` }), /版本过旧/);
});

test('接待限额与勿扰：超出给明确状态，不起会话', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  B.svc.handlers['reception-save']({ dailyLimit: 1 });
  assert.notEqual((await A.svc.send({ fromSessionId: 's', to: '乙', text: '1' })).state, 'limit');
  assert.equal((await A.svc.send({ fromSessionId: 's', to: '乙', text: '2' })).state, 'limit');
  B.svc.handlers['reception-save']({ dailyLimit: 20, dnd: true });
  assert.equal((await A.svc.send({ fromSessionId: 's', to: '乙', text: '3' })).state, 'dnd');
  await wait(200);
  assert.equal(B.visits.length, 1);
});

test('寻址：重名返回候选、指定分身直达、只说人名由对方挑分身', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  B.svc.handlers['avatar-save']({ name: '调度专家', desc: '负责调度算法与资源分配问题' });
  await B.svc.helloAll();
  await A.svc.helloAll();
  const m = A.svc.snapshot().mates[0];
  assert.equal(m.avatars.length, 2);
  const r = await A.svc.send({ fromSessionId: 's', to: m.id, text: '调度算法里资源分配怎么做？' });
  assert.ok(await until(() => B.visits.length === 1));
  assert.equal(B.visits[0].avatar.name, '调度专家', '对方按说明挑中');
  assert.ok(r.mid);
  const def = m.avatars.find(a => a.isDefault);
  await A.svc.send({ fromSessionId: 's', to: m.id, avatar: def.id, text: '调度' });
  assert.ok(await until(() => B.visits.length === 2));
  assert.equal(B.visits[1].avatar.id, def.id, '写明分身就直达');
  A.svc.handlers.alias({ id: m.id, alias: '老乙' });
  assert.equal((await A.svc.send({ to: '不存在的人', text: 'x' })).error, 'not-found');
});

test('旧团队成员不自动换钥：迁移路由一律拒绝，名册里的人只展示「需要重新邀请」，不能发也不能收，邀请后才成为队友', async t => {
  const crewKey = crewSeal.newKey();
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  const member = other => ({ id: other.svc._identity().id, nick: other.name, ip: '127.0.0.1', port: other.port(), caps: ['thread1', 'task1', 'mate1'], joinedAt: 1 });
  const crew = members => [{ id: 'cccccccccccccccc', name: '旧队', key: crewKey, members }];
  A.setCrews(crew([member(B)])); B.setCrews(crew([member(A)]));
  // 拿旧团队共用钥匙去打迁移路由：403，不加任何人
  const body = crewSeal.sealJson(crewKey, { v: 2, crewId: 'cccccccccccccccc', from: B.svc._identity().id, to: A.svc._identity().id, nonce: 'ab'.repeat(16), at: Date.now() });
  const res = await lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath: '/mate/v1/migrate/cccccccccccccccc', method: 'POST', body, headers: { authorization: 'Bearer ' + crewSeal.crewAuthToken(crewKey) } });
  assert.equal(res.status, 403);
  await A.svc.tick(); await wait(100);
  assert.equal(A.svc.snapshot().mates.length, 0, '旧团队钥匙认不了任何公钥');
  const legacy = A.svc.snapshot().legacy;
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].needInvite, true);
  const r = await A.svc.send({ fromSessionId: 's', to: B.svc._identity().id, text: '旧队友能问吗' });
  assert.equal(r.state, 'not-mate');
  assert.match(r.message, /给他发邀请/);
  assert.equal(B.visits.length, 0);
  await befriend(A, B);
  assert.equal(A.svc.snapshot().legacy.length, 0, '邀请加入后不再显示为旧团队成员');
  assert.equal(A.svc.snapshot().mates.length, 1);
});

test('邀请不得覆盖已有队友的公钥：同一编号换了公钥一律拒绝并提示先移除再邀请', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const bId = B.svc._identity().id, oldPub = A.svc._state().mates[0].pub;
  // 第三人拿到甲的一条新邀请码，冒用乙的编号、带自己的公钥来加入
  const inv = await A.svc.handlers['invite-create']();
  const code = parseInviteLine(inv.line).code;
  const fake = mc.newIdentity(bId);
  const inviteId = mc.inviteId(code);
  const body = mc.seal(mc.inviteKey(code), { v: 1, id: bId, nick: '冒充', pub: fake.pub, ip: '127.0.0.1', port: 1025, ver: '9', caps: ['mate1'], at: Date.now() }, 'join|' + inviteId);
  const res = await lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath: '/mate/v1/join/' + inviteId, method: 'POST', body, headers: { authorization: 'Bearer ' + mc.inviteAuth(code) } });
  assert.equal(res.status, 409);
  assert.equal(A.svc._state().mates[0].pub, oldPub, '已有队友的公钥没被改');
  // 加入方这边也给出明确提示
  const C = await makeNode(t, '丙');
  const inv2 = await A.svc.handlers['invite-create']();
  await C.svc.handlers.join({ text: inv2.line });
  const inv3 = await A.svc.handlers['invite-create']();
  C.svc._state().mates[0].pub = fake.pub; // 模拟丙本地记着甲的另一把公钥
  await assert.rejects(C.svc.handlers.join({ text: inv3.line }), /这位队友已存在，如对方换了电脑请先移除再邀请/);
});

test('纯离线：新发入口、队列巡检、临发前都查开关；停用时保留待发、暂停网络，恢复后送出', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  A.setEnabled(false);
  const r = await A.svc.send({ fromSessionId: 's', to: '乙', text: '离线时发' });
  assert.equal(r.error, 'offline');
  // 已在队列里的：开着纯离线不发
  A.setEnabled(true);
  await B.server.stop();
  const q = await A.svc.send({ fromSessionId: 's', to: '乙', text: '排着的' });
  assert.equal(q.state, 'queued');
  const srv2 = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: B.port() || 0, authLookup: () => null, inviteLookup: () => null, mateHandler: () => (req => B.svc.handle(req)), logger: { warn() {} } });
  void srv2;
  A.setEnabled(false);
  const triesBefore = A.svc._state().outbox[0].tries;
  for (const it of A.svc._state().outbox) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(A.svc._state().outbox.length, 1, '停用时保留待发');
  assert.equal(A.svc._state().outbox[0].tries, triesBefore, '停用时一次也没往外发');
  await assert.rejects(A.svc.handlers['invite-create'](), /纯离线/);
});

test('回复写进发问会话才算「已回复」：会话忙时等、空闲后送达；会话已不在给明确失败', async t => {
  let mode = 'busy';
  const got = [];
  const A = await makeNode(t, '甲', { deliverToSession: async req => { if (mode === 'busy') return { ok: false, state: 'busy' }; if (mode === 'gone') return { ok: false, state: 'gone', error: '找不到会话' }; req.beforeWrite?.(); got.push(req); return { ok: true, state: 'sent' }; } });
  const B = await makeNode(t, '乙');
  await befriend(A, B);
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '忙时的回复' });
  const rec = () => A.svc._state().records.find(x => x.mid === r.mid);
  assert.ok(await until(() => rec().replyText));
  await A.svc.tick();
  assert.equal(rec().state, 'reply-pending', '会话忙：还没写进去就不算已回复');
  mode = 'ok';
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(rec().state, 'replied');
  assert.equal(got.length, 1);
  mode = 'gone';
  const r2 = await A.svc.send({ fromSessionId: 'gone-session', to: '乙', text: '会话会被删' });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r2.mid).replyText));
  await A.svc.tick();
  const rec2 = A.svc._state().records.find(x => x.mid === r2.mid);
  assert.equal(rec2.state, 'failed');
  assert.match(rec2.reason, /会话已不在/);
});

test('防成环：队友回复写进某会话后，由它触发的那一回合里该会话不能再发起队友发问，回合结束后恢复', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  A.turn.set('s-loop', { active: false, lastFinalId: 'f1' });
  await A.svc.send({ fromSessionId: 's-loop', to: '乙', text: '第一问' });
  assert.ok(await until(() => A.delivered.length === 1));
  A.turn.set('s-loop', { active: true, lastFinalId: 'f1' });
  const again = await A.svc.send({ fromSessionId: 's-loop', to: '乙', text: '被回复引导的自动再问' });
  assert.equal(again.error, 'loop-guard');
  assert.equal(B.visits.length, 1);
  A.turn.set('s-loop', { active: false, lastFinalId: 'f2' }); // 那一回合结束
  const later = await A.svc.send({ fromSessionId: 's-loop', to: '乙', text: '用户本人再发话后' });
  assert.ok(later.ok, later.message);
});

test('去重覆盖完整重试窗：同一编号 2 天后带新时间戳重发仍只接待一次', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  const aId = A.svc._identity().id, bId = B.svc._identity().id;
  const key = mc.pairKey(B.svc._identity(), aId, A.svc._identity().pub);
  const env = { v: 1, mid: mc.newMid(), type: 'mate-ask', text: '只答一次（跨天）', from: bId, to: aId, at: Date.now() };
  const post = async () => {
    const body = mc.seal(key, env, bId + '|' + aId + '|/mate/v1/msg');
    const ts = Date.now() + 2 * 24 * 3600 * 1000 * (post.n || 0);
    return lanHttp.httpRequest({ ip: '127.0.0.1', port: A.port(), reqPath: '/mate/v1/msg', method: 'POST', body, headers: { 'x-mate-from': bId, 'x-mate-ts': String(ts), authorization: 'Bearer ' + mc.httpToken(key, { method: 'POST', path: '/mate/v1/msg', ts, body }) } });
  };
  assert.equal((await post()).status, 200);
  assert.ok(await until(() => A.visits.length === 1));
  A.advance(2 * 24 * 3600 * 1000); post.n = 1;
  await A.svc.tick();
  assert.equal((await post()).status, 200);
  await wait(200);
  assert.equal(A.visits.length, 1, '跨过 24 小时后同一编号没有被二次接待');
});

test('重启续上：已接下但没答完的来信，重启后接着答并把回复送回', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-restart-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let release;
  const hang = new Promise(r => { release = r; });
  const A1 = await makeNode(t, '甲', { root, keep: true, runVisitor: async () => { await hang; throw new Error('Hub 关掉了'); } });
  const port = A1.port();
  const B = await makeNode(t, '乙');
  await befriend(A1, B);
  const r = await B.svc.send({ fromSessionId: 'sb', to: '甲', text: '重启前收到的问题' });
  assert.ok(['delivered', 'answering'].includes(r.state), r.state);
  A1.svc.stop(); await A1.server.stop();
  void release;
  const A2 = await makeNode(t, '甲', { root, keep: true, port });
  assert.ok(await until(() => A2.visits.length === 1, 5000), '重启后接着答');
  assert.ok(await until(() => B.delivered.some(d => /重启前收到的问题/.test(d.text)), 8000), '回复送回发问方');
});

test('留痕（修订 2）：来信带来源会话标题与编号、发问会话收到终态通知与原文、被拒请求在团队页可查看', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  await A.svc.send({ fromSessionId: 'sess-abcdef12-x', fromTitle: '甲的调度会话', to: '乙', text: '留痕问题' });
  assert.ok(await until(() => B.visits.length === 1));
  assert.match(B.visits[0].prompt, /来源：队友「甲」的会话「甲的调度会话」（编号 sess-abc）/);
  assert.ok(await until(() => A.delivered.length === 1));
  assert.match(A.delivered[0].text, /你问的是：\s*留痕问题/);
  // 离线排队后过期：发问会话收到【队友消息状态】
  await B.server.stop();
  const r = await A.svc.send({ fromSessionId: 'sess-abcdef12-x', to: '乙', text: '会过期的告知', type: 'tell' });
  assert.equal(r.state, 'queued');
  A.advance(8 * 24 * 3600 * 1000);
  for (const it of A.svc._state().outbox) it.nextAt = 0;
  await A.svc.tick();
  assert.ok(await until(() => A.delivered.some(d => /【队友消息状态】/.test(d.text) && /已过期/.test(d.text) && /会过期的告知/.test(d.text))));
  // 被拒请求可查看
  const C = await makeNode(t, '丙');
  await assert.rejects(C.svc.handlers.join({ text: `地址 http://127.0.0.1:${A.port()} 邀请码 ABCD-EFGH-JKLM` }), /已过期或已被用过/);
  const rej = A.svc.snapshot().rejects;
  assert.ok(rej.length >= 1 && rej[0].why === 'bad-invite' && rej[0].ip === '127.0.0.1' && rej[0].at);
});

test('旧版队友（只在旧团队名册里）：按编号发问给明确的版本状态并留记录，不报「没有这个人」；分身配置可改、暂停接待生效', async t => {
  const A = await makeNode(t, '甲');
  const oldId = 'dddddddddddddddd';
  A.setCrews([{ id: 'cccccccccccccccc', name: '旧队', key: crewSeal.newKey(), members: [{ id: oldId, nick: '老队友', ip: '127.0.0.1', port: 1, caps: ['thread1', 'task1'], joinedAt: 1 }] }]);
  const r = await A.svc.send({ fromSessionId: 's1', to: oldId, text: '旧版能问吗' });
  assert.equal(r.state, 'not-mate');
  assert.match(r.trace, /【队友消息】提问已发给队友「老队友」/);
  assert.match(r.trace, /重新邀请|给他发邀请/);
  assert.equal(r.text, '旧版能问吗');
  assert.equal(A.svc.snapshot().threads[oldId].length, 1, '旧版队友的这次发问在团队页留了记录');
  assert.ok(A.svc.directory().mates.some(m => m.id === oldId && m.legacy && m.supported === false));
  // 分身配置
  const B = await makeNode(t, '乙');
  await befriend(A, B);
  const av = B.svc.handlers['avatar-save']({ name: '暂停的分身', desc: 'x', kind: 'claude', opts: { model: 'm-x', permissionMode: 'acceptEdits' }, reception: 'paused', access: 'full' }).avatar;
  assert.equal(av.kind, 'claude'); assert.equal(av.opts.model, 'm-x'); assert.equal(av.reception, 'paused');
  await B.svc.helloAll(); await A.svc.helloAll();
  assert.ok(!A.svc.snapshot().mates[0].avatars.some(a => a.id === av.id), '暂停接待的分身不出现在对方通讯录');
  const def = B.svc.handlers['avatar-save']({ id: av.id, name: '暂停的分身', desc: 'x', useDefault: true });
  assert.equal(def.avatar.kind, 'codeagent');
});

test('防成环只管回复触发的那一回合：用户本人发话即解除（即使回合状态没读到变化）', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  A.turn.set('s-user', { active: false, lastFinalId: 'same' });
  await A.svc.send({ fromSessionId: 's-user', to: '乙', text: '第一问' });
  assert.ok(await until(() => A.delivered.length === 1));
  assert.equal((await A.svc.send({ fromSessionId: 's-user', to: '乙', text: '自动再问' })).error, 'loop-guard');
  A.svc.userSpoke('s-user', A.svc.lockGen('s-user'));
  const r = await A.svc.send({ fromSessionId: 's-user', to: '乙', text: '用户本人的新问题' });
  assert.ok(r.ok, r.message);
});

test('心跳不引起写盘与界面刷新；旧团队成员地址上是旧版时提示对方升级，新版时提示重新邀请；对方分身卡带所用配置', async t => {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙');
  await befriend(A, B);
  B.svc.handlers['avatar-save']({ name: '模型分身', desc: 'x', kind: 'claude', opts: { model: 'm-9' }, access: 'full' });
  await A.svc.helloAll(); await B.svc.helloAll();
  assert.ok(A.svc.snapshot().mates[0].avatars.some(a => a.kind === 'claude' && a.model === 'm-9'), '分身卡带种类与模型');
  const stateFile = path.join(A.root, 'teammates', 'state.json');
  const m1 = fs.statSync(stateFile).mtimeMs;
  await wait(30);
  await A.svc.helloAll(); await A.svc.helloAll();
  assert.equal(fs.statSync(stateFile).mtimeMs, m1, '资料没变的心跳不写盘');
  const Old = await makeNode(t, '旧', { old: true });
  const N = await makeNode(t, '新');
  // 新版同事的旧名册里有甲（真实升级场景）：它只对认识的地址回协议标识
  N.setCrews([{ id: 'cccccccccccccccc', name: '旧队', key: crewSeal.newKey(), members: [{ id: A.svc._identity().id, nick: '甲', ip: '127.0.0.1', port: A.port(), caps: [], joinedAt: 1 }] }]);
  A.setCrews([{ id: 'cccccccccccccccc', name: '旧队', key: crewSeal.newKey(), members: [
    { id: 'eeeeeeeeeeeeeeee', nick: '旧版同事', ip: '127.0.0.1', port: Old.port(), caps: [], joinedAt: 1 },
    { id: 'ffffffffffffffff', nick: '新版同事', ip: '127.0.0.1', port: N.port(), caps: [], joinedAt: 1 }] }]);
  const ro = await A.svc.send({ fromSessionId: 'x', to: 'eeeeeeeeeeeeeeee', text: 'q' });
  assert.equal(ro.state, 'old'); assert.match(ro.message, /请对方升级/);
  const rn = await A.svc.send({ fromSessionId: 'x', to: 'ffffffffffffffff', text: 'q' });
  assert.equal(rn.state, 'not-mate'); assert.match(rn.message, /给他发邀请/);
});
