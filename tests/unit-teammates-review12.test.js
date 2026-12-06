'use strict';
// 团队 tab v2 第十二轮·权限：撤销之后旧的全开会话不能再动。
// 撤销即硬停（回成功前同步发起结束进程树，停不掉重试并在团队页标出）；来访会话（含全开）不走共享 serve / 远程；
// 撤销时清发件箱里旧会话的回复，网络恢复后也不会发出；tick 投递前再查撤销。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 6000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

async function node(t, name, extra = {}, port = 0) {
  const root = extra.root || tmp(t, `mate-r12-${name}-`);
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  const { root: _r, ...rest } = extra;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: '答' }; },
    deliverToSession: async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }, sessionTitle: id => 'T-' + id,
    ...rest,
  });
  svc.start();
  let stopped = false;
  const stop = async () => { if (stopped) return; stopped = true; svc.stop(); await server.stop(); };
  t.after(stop);
  return { svc, root, stop, port: () => server.status().port };
}
async function pair(t, bOpts = {}) {
  const A = await node(t, '甲'), B = await node(t, '乙', bOpts);
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  return { A, B };
}

test('撤销即硬停：保存返回之前已按该会话自己的进程号结束进程树（真实子进程已不在）；停不掉重试 3 次后在团队页标出「旧会话未能停止」', async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
  t.after(() => { try { child.kill(); } catch {} });
  const order = [];
  let closeTries = 0;
  const { A, B } = await pair(t, {
    stopSessionNow: sid => { order.push('stop:' + sid); if (sid === 'v-1') child.kill(); },
    closeSession: async sid => { closeTries += 1; throw new Error('会话仍在'); },
    runVisitor: async req => { req.onSession('v-1'); return { sessionId: 'v-1', text: '答' }; },
  });
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => A.svc._state().records.find(x => x.mid === r.mid).state === 'replied'));
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  order.push('saved');
  assert.deepEqual(order, ['stop:v-1', 'saved'], '回「保存成功」之前已经同步发起停止');
  assert.ok(await until(() => child.exitCode !== null || child.signalCode !== null), '旧会话的进程已不在');
  assert.ok(await until(() => B.svc._state().notices.some(n => n.kind === 'stop-failed'), 8000), '停不掉：团队页标出旧会话未能停止');
  assert.equal(closeTries, 3, '重试 3 次');
  assert.equal(B.svc._state().revoked['v-1'].stopFailed, true);
});

test('撤销时清发件箱：队友离线期间旧全开会话答出的回复排在发件箱里，改只读后被移除；对方恢复上线只收到「请重新提问」，收不到旧答复', async t => {
  const A = await node(t, '甲');
  let release; const gate = new Promise(r => { release = r; });
  const B = await node(t, '乙', { closeSession: async () => {}, runVisitor: async req => { req.onSession('v-full'); await gate; return { sessionId: 'v-full', text: '全开会话读到的机密' }; } });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const av = B.svc._state().avatars[0];
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, kind: 'codeagent', access: 'full' });
  const aPort = A.port(), aRoot = A.root;
  const r = await A.svc.send({ fromSessionId: 's1', to: '乙', text: 'q' });
  assert.ok(await until(() => B.svc._state().records.some(x => x.dir === 'in' && x.mid === r.mid && x.state === 'answering')));
  await A.stop(); // 甲掉线：乙的回复发不出去，留在发件箱
  release();
  assert.ok(await until(() => B.svc._state().outbox.some(i => i.body.type === 'mate-reply' && i.body.ref === r.mid)), '回复排在发件箱');
  B.svc.handlers['avatar-save']({ id: av.id, name: av.name, access: 'readonly' });
  const ob = B.svc._state().outbox;
  assert.ok(!ob.some(i => i.body.type === 'mate-reply' && i.body.ref === r.mid), '旧答复已移出发件箱');
  assert.ok(ob.some(i => i.body.type === 'mate-status' && i.body.ref === r.mid && i.body.state === 'failed' && /重新提问/.test(i.body.reason)));
  assert.equal(B.svc._state().records.find(x => x.dir === 'in' && x.mid === r.mid).replyText, undefined);
  // 甲用同一数据目录、同一端口重新上线：只收到失败状态
  const A2 = await node(t, '甲', { root: aRoot }, aPort);
  B.svc._state().outbox.forEach(i => { i.nextAt = 0; });
  assert.ok(await until(() => A2.svc._state().records.find(x => x.mid === r.mid)?.state === 'failed', 15000), '恢复后收到失败状态');
  assert.ok(!A2.svc._state().records.find(x => x.mid === r.mid).replyText, '旧答复没有送达');
});

test('tick 投递前再查撤销：出自已撤销会话的回复不会发出', async t => {
  const { A, B } = await pair(t);
  const s = B.svc._state();
  const mateId = s.mates[0].id;
  s.revoked['v-x'] = { at: Date.now(), why: 'x' };
  s.records.push({ dir: 'in', mid: 'ref-1', mateId, state: 'replied', replyText: '旧答复' });
  s.outbox.push({ oid: 'o1', mid: 'm1', to: mateId, body: { type: 'mate-reply', ref: 'ref-1', text: '旧答复', mid: 'm1' }, at: Date.now(), exp: Date.now() + 86400000, tries: 0, nextAt: 0, recordMid: '', fromSid: 'v-x' });
  await B.svc.handlers['snapshot']?.();
  B.svc.handlers['avatar-save']({ id: s.avatars[0].id, name: s.avatars[0].name, desc: '触发一次投递' });
  assert.ok(await until(() => !B.svc._state().outbox.some(i => i.oid === 'o1') && B.svc._state().records.find(x => x.mid === 'ref-1').state === 'failed'));
  void A;
});

test('来访会话（只读、全开都算）不走共享 serve，也不走远程主机', () => {
  const rm = require('../core/codeagent-run-mode');
  for (const access of ['full', 'readonly', undefined]) {
    const opts = { purpose: 'teammate-visitor', ...(access ? { visitorAccess: access } : {}), codeagentRunMode: 'serve' };
    assert.equal(rm.usesServeRuntime('codeagent', opts), false, String(access) + '：不走 serve');
    assert.equal(rm.usesServeRuntime('codeagent', { ...opts, codeagentLiteFeature: true }), false);
    assert.equal(rm.remoteAllowed('codeagent', { ...opts, codeagentRemote: { host: 'h', user: 'u' } }), false, String(access) + '：不走远程');
  }
});
