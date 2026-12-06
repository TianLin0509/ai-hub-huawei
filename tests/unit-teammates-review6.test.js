'use strict';
// 团队 tab v2 审核第五轮：
// ③ 只核对记录（没有实际写入）时不上新锁；只在真正写入前上锁。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lanHttp = require('../core/community-crew/lan-http');
const { createHubCliService } = require('../core/hub-cli/service');
const { createTeammatesService } = require('../core/teammates/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function hubCli(t) {
  const dir = tmp(t, 'hub-cli-r6-');
  const live = new Map([['asker-0001', { id: 'asker-0001', kind: 'codeagent', title: '发问的', cwd: dir }]]);
  const sent = [], order = [];
  let clock = Date.parse('2026-12-06T12:00:00Z');
  const deps = {
    getSession: id => live.get(id) || null, getSessionMetadata: id => live.get(id) || null,
    getAllSessions: () => [...live.values()], listKnownSessions: () => [], isAgentTurnActive: () => false,
    sendPrompt: async (id, text, cid) => { order.push('write'); sent.push({ id, text, cid }); return { ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }; },
    submissionStatus: () => null,
    readFinals: () => [], lastFinal: () => null, listAccounts: () => ({ rows: [] }),
  };
  const svc = createHubCliService({ dataDir: dir, deps, now: () => clock, tickMs: 0, logger: { warn() {} } });
  return { svc, sent, order, at: () => clock, advance: ms => { clock += ms; } };
}

test('③ hub-cli：只核对（已提交过、结果未知）时不调 beforeWrite；真正写入前才调一次', async t => {
  const h = hubCli(t);
  let locks = 0;
  const beforeWrite = () => { locks += 1; h.order.push('lock'); };
  const base = { sessionId: 'asker-0001', text: 'y', noQueue: true, submissionId: 'mate-d1', beforeWrite };
  await h.svc.deliver({ ...base, attempted: true });
  await h.svc.deliver({ ...base, attempted: true });
  assert.equal(locks, 0, '只核对不上锁');
  await h.svc.deliver({ ...base, attempted: false });
  assert.equal(locks, 1);
  assert.deepEqual(h.order, ['lock', 'write'], '先上锁再写');
});

async function makeNode(t, name, opts = {}) {
  const root = tmp(t, `mate-r6-${name}-`);
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: true, lastFinalId: 'same' }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; },
    deliverToSession: opts.deliverToSession || (async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }), sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc };
}

test('③ 发问方队列：结果未知后的反复核对不上新锁（锁代次不变）；只有真正写入那次上锁', async t => {
  let n = 0;
  const A = await makeNode(t, '甲', { deliverToSession: async req => { n += 1; if (n === 1) req.beforeWrite?.(); return { ok: false, state: 'unconfirmed', ...(n === 1 ? { wrote: true } : {}) }; } });
  const B = await makeNode(t, '乙');
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  await A.svc.send({ fromSessionId: 's-lock', to: '乙', text: '问一下' });
  assert.ok(await until(() => n >= 1));
  await A.svc.tick();
  const g1 = A.svc.lockGen('s-lock');
  assert.ok(g1 > 0, '写入时上了锁');
  for (let i = 0; i < 3; i++) { for (const it of A.svc._state().backlog) it.nextAt = 0; await A.svc.tick(); }
  assert.ok(n >= 3, '反复核对过');
  assert.equal(A.svc.lockGen('s-lock'), g1, '只核对不换锁');
  assert.equal(A.svc.userSpoke('s-lock', g1), true, '用户在写入后的发话仍能解开这一把');
});
