'use strict';
// 团队 tab v2（负责人 #558）：写入发问会话前把「已提交过」落盘，必须明确成功才允许本次写入；
// 失败就保留待发、本轮 0 次写入，下轮重试保存；全程同一条回复不出现 2 次写入。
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

function hubCli(t, writes) {
  const dir = tmp(t, 'hub-cli-r8-');
  const live = new Map([['s-ask', { id: 's-ask', kind: 'codeagent', title: '发问的', cwd: dir }]]);
  return createHubCliService({ dataDir: dir, now: Date.now, tickMs: 0, logger: { warn() {} }, deps: {
    getSession: id => live.get(id) || null, getSessionMetadata: id => live.get(id) || null,
    getAllSessions: () => [...live.values()], listKnownSessions: () => [], isAgentTurnActive: () => false,
    sendPrompt: async (id, text, cid) => { writes.push({ id, text, cid }); return { ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }; },
    submissionStatus: () => null, readFinals: () => [], lastFinal: () => null, listAccounts: () => ({ rows: [] }),
  } });
}

async function makeNode(t, name, deliverToSession) {
  const root = tmp(t, `mate-r8-${name}-`);
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; },
    deliverToSession, sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc, root };
}

test('写入前「已提交过」落盘失败 → 本轮 0 次写入、保留待发；保存恢复后写 1 次；全程不出现 2 次', async t => {
  const writes = [];
  const cli = hubCli(t, writes);
  const A = await makeNode(t, '甲', req => cli.deliver(req));
  const B = await makeNode(t, '乙', async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; });
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  // 注入：甲的状态文件重命名一律失败（文件被占用）
  const stateFile = path.join(A.root, 'teammates', 'state.json');
  const realRename = fs.renameSync;
  let failing = true;
  fs.renameSync = (from, to) => { if (failing && path.resolve(String(to)) === path.resolve(stateFile)) throw Object.assign(Error('EBUSY: 文件被占用'), { code: 'EBUSY' }); return realRename(from, to); };
  t.after(() => { fs.renameSync = realRename; });
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  const rec = () => A.svc._state().records.find(x => x.mid === r.mid);
  assert.ok(await until(() => rec() && rec().replyText));
  await A.svc.tick();
  const replies = () => writes.filter(w => w.text.startsWith('【队友回复】')).length;
  assert.equal(replies(), 0, '保存失败：本轮 0 次写入');
  assert.equal(rec().state, 'reply-pending', '保留待发');
  assert.ok(!A.svc._state().backlog[0].attempted, '没写就不记「已提交过」');
  // 保存恢复：下一轮写 1 次
  failing = false;
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(replies(), 1);
  assert.equal(rec().state, 'replied');
  for (let i = 0; i < 3; i++) { for (const it of A.svc._state().backlog) it.nextAt = 0; await A.svc.tick(); }
  assert.equal(replies(), 1, '全程只写 1 次');
});

test('hub-cli：beforeWrite 返回 false 或抛错都不写，按明确没发出（retry）处理', async t => {
  const writes = [];
  const cli = hubCli(t, writes);
  for (const beforeWrite of [() => false, () => { throw Error('存不上'); }]) {
    const r = await cli.deliver({ sessionId: 's-ask', text: 'x', noQueue: true, submissionId: 'mate-z', beforeWrite });
    assert.equal(r.state, 'retry'); assert.equal(r.notSent, true);
  }
  assert.equal(writes.length, 0);
  assert.equal((await cli.deliver({ sessionId: 's-ask', text: 'x', noQueue: true, submissionId: 'mate-z', beforeWrite: () => true })).state, 'sent');
  assert.equal(writes.length, 1);
});
