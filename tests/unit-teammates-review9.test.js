'use strict';
// 团队 tab v2 第十轮·权限收口：分身配置指纹（权限档 + 真实目录 + 种类）。
// 保存先落盘再生效；指纹变了停掉该分身所有来访会话；执行器复用与写入前都核对指纹；
// 会话层（getSession 的平铺对象、落盘白名单、重启）带上权限档与指纹；会话入口拦下挂不上只读守卫的种类。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mate-r9-'));
process.env.CLAUDE_HUB_DATA_DIR = TEMP;
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');
const { createVisitorRunner } = require('../main/teammates-visitor');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function makeNode(t, name, extra = {}) {
  const root = tmp(t, `mate-r9-${name}-`);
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

test('阻断 2：保存分身时落盘失败——回报「保存失败」，内存保持旧配置，不出现内存已改而磁盘是旧值', async t => {
  const { B } = await pair(t);
  const av = B.svc._state().avatars[0];
  assert.equal(av.access, 'full', '默认全开（2026-12-11 起）');
  const stateFile = path.join(B.root, 'teammates', 'state.json');
  fs.rmSync(stateFile, { force: true });
  fs.mkdirSync(stateFile); // 状态文件位置被目录占住：写不进去
  assert.throws(() => B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'readonly' }), /保存失败/);
  assert.equal(B.svc._state().avatars[0].access, 'full', '内存仍是旧配置');
  fs.rmSync(stateFile, { recursive: true, force: true });
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'readonly' });
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).avatars[0].access, 'readonly', '落盘后才生效');
});

test('阻断 3：同档换目录——指纹变了，停掉旧目录的来访会话，下次来问不复用、按新目录新起', async t => {
  const closed = [];
  const calls = [];
  const { A, B } = await pair(t, {
    closeSession: async sid => { closed.push(sid); },
    runVisitor: async req => { calls.push(req); const sid = 'v-' + calls.length; req.onSession(sid); return { sessionId: sid, text: '答' }; },
  });
  const av = B.svc._state().avatars[0];
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q1' });
  assert.ok(await until(() => calls.length === 1));
  assert.ok(await until(() => B.svc._state().records.some(r => r.dir === 'in' && r.state === 'replied')));
  const other = tmp(t, 'r9-newdir-');
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, cwd: other });
  assert.ok(await until(() => closed.includes('v-1')), '旧目录的会话被停掉');
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q2' });
  assert.ok(await until(() => calls.length === 2));
  assert.equal(calls[1].sessionId, '', '不复用旧目录的会话');
  assert.equal(calls[1].avatar.cwd.toLowerCase(), fs.realpathSync.native(other).toLowerCase());
  assert.notEqual(calls[1].avatar.fp, calls[0].avatar.fp);
});

test('阻断 1：执行器等 CLI 空闲期间分身被改——不往旧会话写提问，交回接待方改到新会话重新作答', async t => {
  // 执行器层：等空闲时指纹变了，sendPrompt 不被调用
  let fp = 'fp-old', busy = 2;
  const sent = [];
  const runner = createVisitorRunner({
    createSession: async () => ({ id: 'new-x' }), sendPrompt: async (...a) => { sent.push(a); return { ok: true }; },
    getSession: id => (id === 'old-1' ? { id, visitorAccess: 'full', visitorFp: 'fp-old' } : null),
    isAgentTurnActive: () => { if (busy > 0) { busy -= 1; if (!busy) fp = 'fp-new'; return true; } return false; },
    lastFinal: () => null, sleep: async () => {}, pollMs: 1,
  });
  await assert.rejects(runner.run({ sessionId: 'old-1', avatar: { id: 'a', kind: 'codeagent', access: 'full', fp: 'fp-old' }, title: 'x', prompt: 'p', currentFp: () => fp }),
    e => e.code === 'AVATAR_CHANGED');
  assert.equal(sent.length, 0, '没有写进旧会话');
  // 接待层：收到 AVATAR_CHANGED 就按当前配置在新会话重新作答，不判失败
  const calls = [];
  const { A, B } = await pair(t, { runVisitor: async req => {
    calls.push(req);
    if (calls.length === 1) { req.onSession('old-1'); throw Object.assign(new Error('分身配置已改'), { code: 'AVATAR_CHANGED' }); }
    req.onSession('new-2'); return { sessionId: 'new-2', text: '新会话的回答' };
  } });
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].sessionId, '', '重新作答不绑旧会话');
  void B;
});

test('Antigravity P1：getSession 真实返回平铺对象——权限档与指纹一致就复用，不一致就新起', async () => {
  let created = 0;
  const live = new Map([['s-ro', { id: 's-ro', kind: 'codeagent', visitorAccess: 'readonly', visitorFp: 'fp-1' }]]);
  const runner = createVisitorRunner({
    createSession: async () => { created += 1; return { id: 'new-' + created }; }, sendPrompt: async () => ({ ok: true }),
    getSession: id => live.get(id) || (id.startsWith('new-') ? { id, visitorAccess: 'readonly', visitorFp: 'fp-2' } : null), isAgentTurnActive: () => false, lastFinal: (() => { let n = 0; return () => ({ id: 'f' + (n++), text: '答' }); })(),
    sleep: async () => {}, pollMs: 1,
  });
  const out = await runner.run({ sessionId: 's-ro', avatar: { id: 'a', kind: 'codeagent', access: 'readonly', fp: 'fp-1' }, title: 'x', prompt: 'p', currentFp: () => 'fp-1' });
  assert.equal(out.sessionId, 's-ro', '平铺对象里的权限档与指纹对得上：复用');
  assert.equal(created, 0);
  const out2 = await runner.run({ sessionId: 's-ro', avatar: { id: 'a', kind: 'codeagent', access: 'readonly', fp: 'fp-2' }, title: 'x', prompt: 'p', currentFp: () => 'fp-2' });
  assert.equal(out2.sessionId, 'new-1', '指纹不一致：新起');
});

test('Antigravity P1：会话层带上权限档与指纹（对外对象、落盘白名单），会话入口拦下挂不上只读守卫的种类', () => {
  const { SessionManager } = require('../core/session-manager');
  const sm = new SessionManager();
  const pub = sm._toPublic({ id: 'v1', kind: 'codeagent', title: 't', cwd: TEMP, status: 'idle', purpose: 'teammate-visitor', visitorAccess: 'full', visitorFp: 'abc' });
  assert.equal(pub.visitorAccess, 'full');
  assert.equal(pub.visitorFp, 'abc');
  const { RESUME_META_FIELDS } = require('../main/ipc/persistence-handlers');
  assert.ok(RESUME_META_FIELDS.includes('visitorAccess') && RESUME_META_FIELDS.includes('visitorFp'), '休眠落盘与手动重启都带上');
  for (const kind of ['codex', 'gemini', 'kimi', 'deepseek', 'claude']) {
    assert.throws(() => sm.createSession(kind, { purpose: 'teammate-visitor' }), e => e.code === 'VISITOR_READONLY_GATE', kind + '：取不到权限按只读，拒');
    assert.throws(() => sm.createSession(kind, { purpose: 'teammate-visitor', visitorAccess: 'readonly' }), e => e.code === 'VISITOR_READONLY_GATE', kind);
  }
});
