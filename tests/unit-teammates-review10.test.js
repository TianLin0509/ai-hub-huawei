'use strict';
// 团队 tab v2 第十一轮·权限：改分身配置的那一瞬间旧会话还没停干净——用同步的「已撤销」集合收口。
// 1 同步撤销并随保存落盘；2 提交前最后一关（发送层 shouldSubmit）；3 回送前检查；4 指纹路径不转小写。
// 2、3 都在「保存只读成功后、旧进程尚未退出」这个时刻测（closeSession 什么也不做，旧会话一直活着）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService, avatarFp } = require('../core/teammates/service');
const { createVisitorRunner } = require('../main/teammates-visitor');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function makeNode(t, name, extra = {}) {
  const root = tmp(t, `mate-r10-${name}-`);
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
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
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc, root };
}
async function pair(t, bOpts = {}) {
  const A = await makeNode(t, '甲'), B = await makeNode(t, '乙', bOpts);
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  return { A, B };
}
const outRec = (A, mid) => A.svc._state().records.find(x => x.mid === mid);

test('1 同步撤销：保存分身且指纹变了，回「保存成功」之前旧来访会话已记入「已撤销」并落盘；落盘失败连撤销一起退回', async t => {
  const { A, B } = await pair(t, { closeSession: async () => {}, runVisitor: async req => { req.onSession('v-old'); return { sessionId: 'v-old', text: '答' }; } });
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => B.svc._state().threads && Object.values(B.svc._state().threads).includes('v-old')));
  const stateFile = path.join(B.root, 'teammates', 'state.json');
  // 落盘失败：保存失败，撤销与绑定都退回
  fs.rmSync(stateFile, { force: true }); fs.mkdirSync(stateFile);
  assert.throws(() => B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' }), /保存失败/);
  assert.equal(B.svc._state().revoked['v-old'], undefined, '保存失败不留撤销');
  assert.ok(Object.values(B.svc._state().threads).includes('v-old'), '绑定也退回');
  fs.rmSync(stateFile, { recursive: true, force: true });
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  // 函数一返回，磁盘上就已经有撤销记录（不等停进程）
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).revoked['v-old'], '撤销与新配置同一次落盘');
});

test('2 提交前最后一关：保存只读成功后、旧全开进程尚未退出，排在发送层里的提问不写进旧会话，改到新会话作答', async t => {
  const live = new Map();
  let n = 0;
  const written = [];
  let gate = null;
  const finals = new Map();
  const runner = createVisitorRunner({
    createSession: async (kind, opts) => { const id = 'v-' + (++n); live.set(id, { id, kind, visitorAccess: opts.visitorAccess, visitorFp: opts.visitorFp }); return { id }; },
    // 发送层：先排队（gate），轮到时在按回车前调 shouldSubmit，跟 group-chat-watcher 一样
    sendPrompt: async (sid, text, subId, extra = {}) => {
      if (gate) await gate.p;
      if (extra.shouldSubmit && !extra.shouldSubmit()) return { ok: false, stopped: true, notSent: true };
      written.push(sid); finals.set(sid, { id: 'f-' + sid + '-' + written.length, text: sid + ' 的回答' }); return { ok: true };
    },
    getSession: id => live.get(id) || null, isAgentTurnActive: () => false, lastFinal: sid => finals.get(sid) || null,
    sleep: ms => wait(Math.min(ms, 5)), pollMs: 5,
  });
  const { A, B } = await pair(t, { closeSession: async () => { /* 旧进程迟迟不退出 */ }, runVisitor: req => runner.run(req) });
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const r1 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q1' });
  assert.ok(await until(() => outRec(A, r1.mid).state === 'replied'));
  assert.deepEqual(written, ['v-1']);
  // 第二问卡在发送层排队
  let release; gate = { p: new Promise(r => { release = r; }) };
  const r2 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q2' });
  assert.ok(await until(() => B.svc._state().records.some(x => x.dir === 'in' && x.mid === r2.mid && x.state === 'answering')));
  await wait(100);
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  assert.ok(live.has('v-1'), '旧全开进程还活着');
  gate = null; release();
  assert.ok(await until(() => outRec(A, r2.mid).state === 'replied'), '改到新会话作答');
  assert.deepEqual(written, ['v-1', 'v-2'], '第二问没有写进旧全开会话 v-1');
  assert.equal(live.get('v-2').visitorAccess, 'readonly');
  assert.match(outRec(A, r2.mid).replyText, /v-2/);
});

test('3 回送前检查：保存只读成功后、旧全开进程尚未退出，它答出来的结果不发给队友，回告「请重新提问」', async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  let calls = 0;
  const { A, B } = await pair(t, { closeSession: async () => { /* 旧进程迟迟不退出 */ }, runVisitor: async req => {
    calls += 1;
    req.onSession('v-full'); req.onSent?.('b0');
    if (calls === 2) await gate; // 第二问：正在全开会话里作答
    return { sessionId: 'v-full', text: '全开会话的答复（读了目录外的东西）' };
  } });
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const r1 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q1' });
  assert.ok(await until(() => outRec(A, r1.mid).state === 'replied'));
  const r2 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q2' });
  assert.ok(await until(() => calls === 2));
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  release();
  assert.ok(await until(() => outRec(A, r2.mid).state === 'failed'));
  assert.match(outRec(A, r2.mid).reason, /重新提问/);
  assert.ok(!outRec(A, r2.mid).replyText, '旧会话的答复没有发给队友');
  const inRec = B.svc._state().records.find(x => x.dir === 'in' && x.mid === r2.mid);
  assert.ok(!inRec.replyText);
});

test('4 指纹里的真实路径不转小写：只差大小写的两个目录指纹不同', () => {
  const a = avatarFp({ access: 'readonly', kind: 'codeagent', cwd: 'D:\\Work\\Data' });
  const b = avatarFp({ access: 'readonly', kind: 'codeagent', cwd: 'D:\\work\\data' });
  assert.notEqual(a, b);
  assert.equal(a, avatarFp({ access: 'readonly', kind: 'codeagent', cwd: 'D:\\Work\\Data\\' }), '只去掉末尾分隔符');
});
