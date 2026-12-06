'use strict';
// 团队 tab v2（负责人 #546 简化方案）：重启时不自动判断、也不自动重写。
// 已提交过但没拿到确认的回送 → 「结果未知」终态，0 次写入，不往发问会话写任何东西，团队页能展开看原回复；
// 从未提交过的回送 → 重启后照常提交 1 次。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lanHttp = require('../core/community-crew/lan-http');
const { createTeammatesService } = require('../core/teammates/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }

async function makeNode(t, name, root, deliverToSession) {
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  const make = deliver => createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答：第一行\n第二行' }; },
    deliverToSession: deliver, sessionTitle: id => 'T-' + id,
  });
  svc = make(deliverToSession);
  svc.start();
  const node = { get svc() { return svc; }, restart(deliver) { svc.stop(); svc = make(deliver); svc.start(); return svc; } };
  t.after(async () => { svc.stop(); await server.stop(); });
  return node;
}
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('重启时已提交未确认的回复 → 终态「结果未知」、0 次写入、不给发问会话写任何东西；团队页能看到原回复全文', async t => {
  const before = [];
  const A = await makeNode(t, '甲', tmp(t, 'mate-r7-a-'), async req => { before.push(req); req.beforeWrite?.(); return { ok: false, state: 'unconfirmed', wrote: true }; });
  const B = await makeNode(t, '乙', tmp(t, 'mate-r7-b-'), async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  assert.ok(await until(() => before.length >= 1));
  await A.svc.tick();
  // Hub 重启
  const after = [];
  A.restart(async req => { after.push(req); req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  for (let i = 0; i < 3; i++) await A.svc.tick();
  const rec = A.svc._state().records.find(x => x.mid === r.mid);
  assert.equal(rec.state, 'unknown');
  assert.equal(rec.reason, '回复可能已写入发问会话，Hub 重启时未能确认');
  assert.equal(after.length, 0, '重启后 0 次写入（回复和状态通知都不写）');
  assert.equal(A.svc._state().backlog.length, 0, '不再重试');
  const mateId = A.svc.snapshot().mates[0].id;
  const row = A.svc.snapshot().threads[mateId].find(x => x.sessionId === 's-ask');
  assert.equal(row.state, 'unknown');
  assert.equal(row.unknown.length, 1);
  assert.equal(row.unknown[0].reply, '乙 的回答：第一行\n第二行', '团队页能展开看原回复全文');
});

test('从未提交过的回送（重启前还没轮到）→ 重启后照常提交 1 次并标已回复', async t => {
  const before = [];
  const A = await makeNode(t, '甲', tmp(t, 'mate-r7-c-'), async req => { before.push(req); return { ok: false, state: 'busy' }; }); // 会话一直忙，没写过
  const B = await makeNode(t, '乙', tmp(t, 'mate-r7-d-'), async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  assert.ok(await until(() => before.length >= 1));
  await A.svc.tick();
  assert.equal(A.svc._state().backlog[0].attempted, undefined, '没写过');
  const after = [];
  A.restart(async req => { after.push(req); req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  await A.svc.tick();
  assert.equal(after.filter(c => c.text.startsWith('【队友回复】')).length, 1, '重启后首次提交 1 次');
  assert.equal(A.svc._state().records.find(x => x.mid === r.mid).state, 'replied');
  assert.ok(!after[0].text.includes('[hub-mate-delivery:'), '回送正文干净，不带编号行');
});

test('写到一半 Hub 退出（提交前已把「已提交过」落盘）：重启后同样按「结果未知」处理，不写第二遍', async t => {
  let release;
  const A = await makeNode(t, '甲', tmp(t, 'mate-r7-e-'), async req => { req.beforeWrite?.(); await new Promise(r => { release = r; }); return { ok: true, state: 'sent' }; });
  const B = await makeNode(t, '乙', tmp(t, 'mate-r7-f-'), async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  assert.ok(await until(() => typeof release === 'function'));
  const after = [];
  A.restart(async req => { after.push(req); return { ok: true, state: 'sent' }; }); // 旧进程的写入还没返回就「退出」
  await A.svc.tick();
  assert.equal(after.length, 0);
  assert.equal(A.svc._state().records.find(x => x.mid === r.mid).state, 'unknown');
  release();
});
