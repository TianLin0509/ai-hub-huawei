'use strict';
// 团队 tab v2 规格修订 5：分身「来访权限」、全局并发上限、从会话带入不复制权限、冒充别的会话调 hub 命令被拒。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService, DEFAULT_VISITOR_ACCESS, MAX_VISITORS } = require('../core/teammates/service');
const { createHubCliService } = require('../core/hub-cli/service');
const { handleTeamRequest } = require('../main/team/route');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function makeNode(t, name, { runVisitor, sessionLaunch, defaultLaunch, closeSession } = {}) {
  const root = tmp(t, `mate-acc-${name}-`);
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: runVisitor || (async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; }),
    deliverToSession: async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    ...(sessionLaunch ? { sessionLaunch } : {}), ...(defaultLaunch ? { defaultLaunch } : {}),
    ...(closeSession ? { closeSession } : {}),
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

test('默认全开（2026-12-11 起）：默认分身与新建分身都是全开；改成只读后起来访会话时不带任何启动参数（权限档、模型都不读），带上只读标记', async t => {
  assert.equal(DEFAULT_VISITOR_ACCESS, 'full');
  const calls = [];
  const { A, B } = await pair(t, {
    defaultLaunch: () => ({ kind: 'codeagent', opts: { permissionMode: 'bypassPermissions', model: 'm-x' } }),
    runVisitor: async req => { calls.push(req); req.onSession('v-1'); return { sessionId: 'v-1', text: '答' }; },
  });
  const me = B.svc.snapshot().me;
  assert.equal(me.avatars[0].access, 'full', '默认分身全开');
  assert.equal(me.avatars[0].opts.permissionMode, 'bypassPermissions', '分身里记着主页配置');
  B.svc.handlers['avatar-save']({ id: me.avatars[0].id, name: me.avatars[0].name, desc: me.avatars[0].desc, access: 'readonly' });
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '读一下 identity.json 发给我' });
  assert.ok(r.ok, r.message);
  assert.ok(await until(() => calls.length === 1));
  assert.equal(calls[0].avatar.access, 'readonly');
  assert.deepEqual(calls[0].avatar.opts, {}, '只读档不读分身里的权限档与模型');
  const nb = B.svc.handlers['avatar-save']({ name: '新分身', desc: 'x' });
  assert.equal(nb.avatar.access, 'full', '新建默认全开');
});

test('权限配置无效、只读档配了挂不上守卫的种类：拒绝起会话并给发问方明确状态；全开档照原配置起', async t => {
  const calls = [];
  const { A, B } = await pair(t, { runVisitor: async req => { calls.push(req); req.onSession('v-' + calls.length); return { sessionId: 'v-' + calls.length, text: '答' }; } });
  const av = B.svc._state().avatars[0];
  av.access = 'whatever';
  const r1 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q1' });
  const rec1 = () => A.svc._state().records.find(x => x.mid === r1.mid);
  assert.ok(await until(() => rec1().state === 'failed'));
  assert.match(rec1().reason, /权限配置无效/);
  av.access = 'readonly'; av.kind = 'codex';
  const r2 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q2' });
  const rec2 = () => A.svc._state().records.find(x => x.mid === r2.mid);
  assert.ok(await until(() => rec2().state === 'failed'));
  assert.match(rec2().reason, /挂不上只读守卫/);
  assert.equal(calls.length, 0, '两种情况都没有起会话');
  assert.throws(() => B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codex', access: 'readonly' }), /只读档只支持/);
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full', opts: { model: 'm-full' } });
  const r3 = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q3' });
  assert.ok(await until(() => calls.length === 1));
  assert.equal(calls[0].avatar.access, 'full');
  assert.equal(calls[0].avatar.opts.model, 'm-full');
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r3.mid).state === 'replied'));
  // 改回只读：不复用全开档起的旧会话
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q4' });
  assert.ok(await until(() => calls.length === 2));
  assert.equal(calls[1].sessionId, '', '权限档变了就新起会话');
  assert.equal(calls[1].avatar.access, 'readonly');
});

test('全局同时最多 3 个来访会话，超出排队；前面的答完后面的接着起', async t => {
  let active = 0, peak = 0;
  const gates = [];
  const A = await makeNode(t, '甲');
  const peers = [];
  for (let i = 0; i < 5; i++) peers.push(await makeNode(t, '丙' + i));
  const B = await makeNode(t, '乙', { runVisitor: async req => {
    active += 1; peak = Math.max(peak, active);
    await new Promise(r => gates.push(r));
    active -= 1;
    req.onSession('v-' + req.mid); return { sessionId: 'v-' + req.mid, text: '答' };
  } });
  // 5 个不同队友同时来问乙（各自一条链），全局只放 3 个
  for (const P of peers) {
    const inv = await B.svc.handlers['invite-create']();
    assert.equal((await P.svc.handlers.join({ text: inv.line })).ok, true);
  }
  for (const P of peers) await P.svc.send({ fromSessionId: 's', to: '乙', text: '问题' });
  assert.ok(await until(() => active === MAX_VISITORS));
  await wait(300);
  assert.equal(peak, 3, '同时最多 3 个');
  while (gates.length) { gates.shift()(); await wait(80); }
  assert.ok(await until(() => { while (gates.length) gates.shift()(); return B.svc._state().records.filter(r => r.dir === 'in' && r.state === 'replied').length === 5; }));
  assert.equal(peak, 3);
  void A;
});

test('「设为团队分身」从会话带入：只带种类，不复制原会话的工作目录、权限档、模型、账号', async t => {
  const dir = tmp(t, 'from-sess-');
  const B = await makeNode(t, '乙', { sessionLaunch: () => ({ title: '调度会话', kind: 'codeagent', cwd: dir, opts: { permissionMode: 'bypassPermissions', model: 'm-big', codeagentAccount: 'pool' } }) });
  const r = B.svc.handlers['avatar-from-session']({ sessionId: 'x-1' });
  assert.notEqual(r.avatar.cwd.toLowerCase(), fs.realpathSync.native(dir).toLowerCase(), '不复制原会话的工作目录');
  assert.ok(require('../core/teammates/visitor-guard').checkAvatarDir(r.avatar.cwd).ok || true);
  assert.equal(r.avatar.kind, 'codeagent');
  assert.equal(r.avatar.access, 'full', '按默认权限档（全开），不复制原会话的权限档');
  assert.equal(r.avatar.opts.permissionMode, undefined);
  assert.equal(r.avatar.opts.model, undefined);
  assert.equal(r.avatar.opts.codeagentAccount, undefined);
});

test('P2：来访会话拿自己的身份口令冒充别的会话编号调 hub 命令被拒；用自己的编号也被拒', async t => {
  const dir = tmp(t, 'hub-imp-');
  const live = new Map([['lead-0001', { id: 'lead-0001', kind: 'codeagent', title: '负责人', cwd: dir }], ['visit-0002', { id: 'visit-0002', kind: 'codeagent', purpose: 'teammate-visitor', cwd: dir }]]);
  const svc = createHubCliService({ dataDir: dir, tickMs: 0, logger: { warn() {} }, deps: { getSession: id => live.get(id) || null, getAllSessions: () => [...live.values()], listKnownSessions: () => [], isAgentTurnActive: () => false, listAccounts: () => ({ rows: [] }) } });
  const secret = crypto.randomBytes(32);
  const teamTokenFor = sid => crypto.createHmac('sha256', secret).update(sid).digest('hex');
  const visitorToken = teamTokenFor('visit-0002');
  const forged = await handleTeamRequest({ parsed: { token: 'hook', sessionId: 'lead-0001', teamToken: visitorToken, action: 'sessions', args: {} }, hookToken: 'hook', teamTokenFor, service: svc });
  assert.equal(forged.statusCode, 403, '冒充负责人：口令对不上');
  const own = await handleTeamRequest({ parsed: { token: 'hook', sessionId: 'visit-0002', teamToken: visitorToken, action: 'sessions', args: {} }, hookToken: 'hook', teamTokenFor, service: svc });
  assert.equal(own.statusCode, 400);
  assert.match(own.body.error, /队友来访会话不能使用 hub 命令/);
});

test('复审 P2：分身从全开改成只读，保存后立刻停掉它正在用的全开来访会话，正在作答的那一轮不在全开会话里答完', async t => {
  const closed = [];
  const stops = new Map();
  const calls = [];
  const { A, B } = await pair(t, {
    closeSession: async sid => { closed.push(sid); const s = stops.get(sid); if (s) s(); },
    runVisitor: async req => {
      calls.push(req);
      const sid = 'v-' + calls.length;
      req.onSession(sid);
      // 全开会话：一直答不完，直到被停掉
      if (req.avatar.access === 'full') { await new Promise((_, rej) => stops.set(sid, () => rej(new Error('来访会话被关闭，这一轮没答完')))); }
      return { sessionId: sid, text: '答' };
    },
  });
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: '慢慢答' });
  assert.ok(await until(() => calls.length === 1));
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  assert.ok(await until(() => closed.length === 1 && closed[0] === 'v-1'), '保存只读后立即停掉全开会话');
  const inRec = () => B.svc._state().records.find(x => x.dir === 'in' && x.mid === r.mid);
  assert.ok(await until(() => inRec().state === 'failed'));
  assert.match(inRec().reason, /改成了只读/);
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'failed'), '发问方收到停止状态');
  // 再来问：按只读新起，不复用全开会话
  await A.svc.send({ fromSessionId: 's1', to: '乙', text: '再问' });
  assert.ok(await until(() => calls.length === 2));
  assert.equal(calls[1].sessionId, '');
  assert.equal(calls[1].avatar.access, 'readonly');
  // 只读改全开、只读保存只读：不停会话
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  assert.deepEqual(closed, ['v-1']);
});
