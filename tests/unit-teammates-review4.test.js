'use strict';
// 团队 tab v2 审核第三轮（合入前最后一轮）：
// ① 回送只认原文逐字确认；content-mismatch 报给发问方；结果未知只按同一编号核对、绝不重写（含被记成 failed 的未知结果）。
// ② 被锁回合里组队入口（propose / send / restart）同样拒绝。
// ③ 旧版识别改正向：只有对方明确回新协议标识才算新版，旧服务器对未知路由回 403 也算旧版。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const lanHttp = require('../core/community-crew/lan-http');
const crewSeal = require('../core/community-crew/seal');
const { createHubCliService } = require('../core/hub-cli/service');
const { createTeammatesService } = require('../core/teammates/service');
const { createTeamService } = require('../main/team/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function hubCli(t) {
  const dir = tmp(t, 'hub-cli-r4-');
  const live = new Map([['asker-0001', { id: 'asker-0001', kind: 'codeagent', title: '发问的', cwd: dir }]]);
  const status = new Map(), sent = [];
  let sendResult = () => ({ ok: true, sendStatus: 'ok' });
  const deps = {
    getSession: id => live.get(id) || null, getSessionMetadata: id => live.get(id) || null,
    getAllSessions: () => [...live.values()], listKnownSessions: () => [], isAgentTurnActive: () => false,
    sendPrompt: async (id, text, cid) => { sent.push({ id, text, cid }); return sendResult(id, text, cid); },
    submissionStatus: (sid, id) => status.get(sid + '|' + id) || null,
    readFinals: () => [], lastFinal: () => null, listAccounts: () => ({ rows: [] }),
  };
  const svc = createHubCliService({ dataDir: dir, deps, now: () => Date.parse('2026-12-06T12:00:00Z'), tickMs: 0, logger: { warn() {} } });
  return { svc, status, sent, setSend: fn => { sendResult = fn; } };
}
const go = (h, extra = {}) => h.svc.deliver({ sessionId: 'asker-0001', text: '【队友回复】x', noQueue: true, submissionId: 'mate-1', ...extra });

test('① content-mismatch 不算送达，单独报 mismatch；只有原文逐字确认才 sent', async t => {
  const h = hubCli(t);
  h.setSend(() => ({ ok: true, sendStatus: 'ok', receipt: { status: 'content-mismatch' } }));
  assert.equal((await go(h)).state, 'mismatch');
  h.status.set('asker-0001|mate-2', 'content-mismatch');
  assert.equal((await go(h, { submissionId: 'mate-2' })).state, 'mismatch', '事后核对到正文不一致同样报 mismatch');
  h.setSend(() => ({ ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }));
  assert.equal((await go(h, { submissionId: 'mate-3' })).state, 'sent');
});

test('① 结果未知与明确没发出分开：未知（含被记成 failed、提交途中抛错）只按同一编号核对、绝不重写；明确没发出才重试', async t => {
  const h = hubCli(t);
  // 提交途中抛错：结果未知
  h.setSend(() => { throw Error('写入超时'); });
  assert.equal((await go(h)).state, 'unconfirmed');
  // 回执被记成 failed（未知结果在回执里就是 failed），调用方标了 attempted：只核对，不再写第二遍
  h.status.set('asker-0001|mate-1', 'failed');
  h.setSend(() => ({ ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }));
  const before = h.sent.length;
  assert.equal((await go(h, { attempted: true })).state, 'unconfirmed');
  assert.equal(h.sent.length, before, '同一编号不重写');
  h.status.set('asker-0001|mate-1', 'confirmed');
  assert.equal((await go(h, { attempted: true })).state, 'sent', '核对到已确认就算送达');
  assert.equal(h.sent.length, before);
  // 明确没发出：可以重试
  h.setSend(() => ({ ok: false, notSent: true, message: '没进去' }));
  assert.equal((await go(h, { submissionId: 'mate-9' })).state, 'retry');
  // ok:false 但没说没发出：未知，不重试
  h.setSend(() => ({ ok: false, error: 'send-threw' }));
  assert.equal((await go(h, { submissionId: 'mate-10' })).state, 'unconfirmed');
});

async function makeNode(t, name, opts = {}) {
  const root = tmp(t, `mate-r4-${name}-`);
  let svc = null, crews = [];
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => crews };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: () => ({ active: false, lastFinalId: 'f' + (++seq) }), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; },
    deliverToSession: opts.deliverToSession || (async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }), sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc, port: () => server.status().port, setCrews: c => { crews = c; } };
}

test('① 发问方送达队列：结果未知后带 attempted 只核对；正文不一致标失败并给发问会话发状态通知', async t => {
  const calls = [];
  let mode = 'unknown';
  const A = await makeNode(t, '甲', { deliverToSession: async req => {
    calls.push(req);
    if (req.text.startsWith('【队友消息状态】')) return { ok: true, state: 'sent' };
    return mode === 'unknown' ? { ok: false, state: 'unconfirmed' } : { ok: false, state: 'mismatch' };
  } });
  const B = await makeNode(t, '乙');
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  const rec = () => A.svc._state().records.find(x => x.mid === r.mid);
  assert.ok(await until(() => calls.length >= 1));
  await A.svc.tick();
  assert.equal(calls[0].attempted, false, '第一次提交');
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  const replies = calls.filter(c => c.text.startsWith('【队友回复】'));
  assert.ok(replies.length >= 2);
  assert.equal(replies.at(-1).attempted, true, '结果未知之后只核对，不重写');
  assert.equal(new Set(replies.map(c => c.submissionId)).size, 1);
  mode = 'mismatch';
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(rec().state, 'failed');
  assert.match(rec().reason, /正文与原文不一致/);
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  assert.ok(calls.some(c => c.text.startsWith('【队友消息状态】') && /正文与原文不一致/.test(c.text)), '发问会话收到明确报错');
});

test('② 被锁回合里组队入口（建会话、发话、重启派任务）同样拒绝；解锁后照常', async t => {
  const dir = tmp(t, 'mate-r4-team-');
  let locked = true;
  const sessions = new Map([['lead-0001', { id: 'lead-0001', kind: 'codeagent', cwd: dir }]]);
  const service = createTeamService({ getHubDataDir: () => dir, getConfig: () => ({}), listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    sessionManager: { getSession: id => sessions.get(id), isAgentTurnActive: () => false }, commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async () => { throw Error('should not create'); }, submitPrompt: async () => ({ ok: true }),
    teammates: () => ({ isLocked: sid => locked && sid === 'lead-0001' }) });
  t.after(() => { service.freeze(); service.stop(); });
  for (const [action, args] of [['propose', { goal: 'g', members: [{ role: 'r', task: 't' }] }], ['send', { to: 'm1', message: '帮我问队友' }], ['restart', { memberId: 'm1' }]]) {
    await assert.rejects(service.invoke('lead-0001', action, args), /由队友的回复或状态通知触发/, action);
  }
  assert.ok(await service.invoke('lead-0001', 'status', {}), '只读状态照常');
  locked = false;
  await assert.rejects(service.invoke('lead-0001', 'send', { to: 'm1', message: 'x' }), err => !/由队友的回复/.test(err.message), '解锁后不再被防成环拦');
});

test('③ 旧版识别改正向：旧服务器对未知路由回 403 也判旧版（提示升级）；明确回新协议标识才算新版（提示重新邀请）', async t => {
  const old = http.createServer((req, res) => { req.resume(); res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"error":"forbidden"}'); });
  await new Promise(r => old.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => old.close(r)));
  const A = await makeNode(t, '甲'), N = await makeNode(t, '新');
  N.setCrews([{ id: 'cccccccccccccccc', name: '旧队', key: crewSeal.newKey(), members: [{ id: A.svc._identity().id, nick: '甲', ip: '127.0.0.1', port: A.port(), caps: [], joinedAt: 1 }] }]);
  A.setCrews([{ id: 'cccccccccccccccc', name: '旧队', key: crewSeal.newKey(), members: [
    { id: 'eeeeeeeeeeeeeeee', nick: '旧版同事', ip: '127.0.0.1', port: old.address().port, caps: [], joinedAt: 1 },
    { id: 'ffffffffffffffff', nick: '新版同事', ip: '127.0.0.1', port: N.port(), caps: [], joinedAt: 1 }] }]);
  const ro = await A.svc.send({ fromSessionId: 'x', to: 'eeeeeeeeeeeeeeee', text: 'q' });
  assert.equal(ro.state, 'old', JSON.stringify(ro));
  assert.match(ro.message, /对方版本过旧，请对方升级；升级后还需要.*发邀请/);
  const rn = await A.svc.send({ fromSessionId: 'x', to: 'ffffffffffffffff', text: 'q' });
  assert.equal(rn.state, 'not-mate');
});
