'use strict';
// 团队 tab v2 审核第四轮：
// ① 只排上队不算送达；过期给发问会话写失败状态。
// ② 防成环锁按代次：解锁只解开提交时对应代次的锁，较早的确认清不掉之后新上的锁。
// ③ /mate/v1/ping 只回给队友或本机旧名册里的人的地址，其余来源一律拒绝。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const lanHttp = require('../core/community-crew/lan-http');
const { createHubCliService } = require('../core/hub-cli/service');
const { createTeammatesService } = require('../core/teammates/service');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(30); } return false; }
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function hubCli(t) {
  const dir = tmp(t, 'hub-cli-r5-');
  const live = new Map([['asker-0001', { id: 'asker-0001', kind: 'codeagent', title: '发问的', cwd: dir }]]);
  const sent = [];
  let clock = Date.parse('2026-12-06T12:00:00Z'), found = null, sendResult = () => ({ ok: true, sendStatus: 'ok' });
  const deps = {
    getSession: id => live.get(id) || null, getSessionMetadata: id => live.get(id) || null,
    getAllSessions: () => [...live.values()], listKnownSessions: () => [], isAgentTurnActive: () => false,
    sendPrompt: async (id, text, cid) => { sent.push({ id, text, cid }); return sendResult(); },
    submissionStatus: () => null, // 重启后：内存回执全没了
    readFinals: () => [], lastFinal: () => null, listAccounts: () => ({ rows: [] }),
  };
  const svc = createHubCliService({ dataDir: dir, deps, now: () => clock, tickMs: 0, logger: { warn() {} } });
  return { svc, sent, at: () => clock, advance: ms => { clock += ms; }, setFound: v => { found = v; }, setSend: fn => { sendResult = fn; } };
}

test('① 只排上队（ok:true、queued:true、无逐条回执）不算送达，按未确认处理', async t => {
  const h = hubCli(t);
  for (const reply of [{ ok: true, sendStatus: 'queued', queued: true }, { ok: true, sendStatus: 'ok' }, { ok: true, queuedWhileBusy: true }]) {
    h.setSend(() => reply);
    const r = await h.svc.deliver({ sessionId: 'asker-0001', text: 'x', noQueue: true, submissionId: 'mate-q' + h.sent.length });
    assert.equal(r.state, 'unconfirmed', JSON.stringify(reply));
  }
});

async function makeNode(t, name, opts = {}) {
  const root = opts.root || tmp(t, `mate-r5-${name}-`);
  let svc = null, crews = [];
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => crews };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true, now: opts.now || Date.now,
    turnState: opts.turnState || (() => ({ active: false, lastFinalId: 'f' + (++seq) })), bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; },
    deliverToSession: opts.deliverToSession || (async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }), sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc, root, port: () => server.status().port, setCrews: c => { crews = c; } };
}
async function befriend(A, B) {
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
}

test('① 发问方队列：结果未知后「已提交过」落盘；7 天过期给发问会话写明确失败状态', async t => {
  let offset = 0;
  const now = () => Date.now() + offset;
  const calls = [];
  const deliver = async req => { calls.push(req); return req.text.startsWith('【队友消息状态】') ? { ok: true, state: 'sent' } : (req.beforeWrite?.(), { ok: false, state: 'unconfirmed', wrote: true }); };
  const A = await makeNode(t, '甲', { now, deliverToSession: deliver });
  const B = await makeNode(t, '乙');
  await befriend(A, B);
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  assert.ok(await until(() => calls.length >= 1));
  await A.svc.tick();
  const disk = JSON.parse(fs.readFileSync(path.join(A.root, 'teammates', 'state.json'), 'utf8'));
  const item = disk.backlog.find(x => x.kind === 'reply');
  assert.equal(item.attempted, true); assert.ok(item.attemptedAt > 0);
  // 过期：标失败，并经送达队列给发问会话写一条【队友消息状态】
  offset += 8 * 24 * 3600e3;
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  const rec = A.svc._state().records.find(x => x.mid === r.mid);
  assert.equal(rec.state, 'failed');
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  const notice = calls.find(c => c.text.startsWith('【队友消息状态】') && c.sessionId === 's-ask');
  assert.ok(notice, '发问会话收到失败状态');
  assert.match(notice.text, /7 天内一直没能确认/);
});

test('② 锁按代次：较早的用户输入确认（旧代次）清不掉之后新上的锁；对应代次才解开', async t => {
  const turn = { active: true, lastFinalId: 'same' };
  const A = await makeNode(t, '甲', { turnState: () => turn });
  const B = await makeNode(t, '乙');
  await befriend(A, B);
  await A.svc.send({ fromSessionId: 's-gen', to: '乙', text: '第一问' });
  assert.ok(await until(() => A.svc.lockGen('s-gen') !== null));
  const g1 = A.svc.lockGen('s-gen');
  await A.svc.send({ fromSessionId: 's-other', to: '乙', text: '另一个会话的问题' }); // 不影响 s-gen
  // s-gen 又写进一条（新回复）→ 新代次
  await A.svc.userSpoke('s-gen', g1); // 先正常解开，再模拟后续
  turn.active = false;
  const r2 = await A.svc.send({ fromSessionId: 's-gen', to: '乙', text: '第二问' });
  assert.ok(r2.ok, r2.message);
  turn.active = true;
  assert.ok(await until(() => (A.svc.lockGen('s-gen') || 0) > g1));
  const g2 = A.svc.lockGen('s-gen');
  assert.equal(A.svc.userSpoke('s-gen', g1), false, '旧代次的确认清不掉新锁');
  assert.equal(A.svc.isLocked('s-gen'), true);
  assert.equal(A.svc.userSpoke('s-gen', g2), true);
  assert.equal(A.svc.isLocked('s-gen'), false);
});

test('② 输入框提交时记下当时的锁代次，确认开始时只按这个代次解锁（之后新上的锁不受影响）', async t => {
  const file = path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js');
  const localRequire = createRequire(file);
  let gen = 1;
  const calls = [];
  const fakeGlobal = { __teammates: { lockGen: () => gen, userSpoke: (sid, g) => calls.push([sid, g]) } };
  const context = vm.createContext({ module: { exports: {} }, console, process, Buffer, AbortController, setTimeout, clearTimeout, setImmediate, clearImmediate, global: fakeGlobal,
    require: name => name === '../../core/group-chat-watcher.js' ? { codeAgentInputAction: async () => ({ ok: true }), sendToPty: async () => ({ ok: true }) } : localRequire(name) });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  const manager = new EventEmitter();
  manager.getSession = id => id === 's1' ? { kind: 'codeagent' } : null;
  const handlers = new Map();
  const reg = context.module.exports.registerPromptSubmitIpc({ handle: (n, fn) => handlers.set(n, fn) }, {
    sessionManager: manager, sendToRenderer() {}, logger: { warn() {} }, commandTranscriptStore: { begin: () => ({ duplicate: false }), finish() {}, discard() {} } });
  t.after(() => reg.dispose());
  await handlers.get('session:send-prompt')(null, { sessionId: 's1', text: '用户的话', clientSubmissionId: 'c1', fromComposer: true });
  gen = 2; // 确认到来之前，又有一条队友回复写进来、上了新锁
  manager.emit('agent-turn-started', { signalSource: 'claude-user-prompt-submit', sessionId: 's1', prompt: '用户的话', submittedAt: Date.now() + 5 });
  assert.deepEqual(calls, [['s1', 1]], '解锁请求带的是提交时那把锁的代次');
});

test('③ 协议探测只回给队友或本机旧名册里的人的地址；陌生地址与别的未授权请求一样拒绝并记日志', async t => {
  const A = await makeNode(t, '甲');
  const ping = ip => A.svc.handle({ pathname: '/mate/v1/ping', headers: {}, body: Buffer.from('{}'), remoteIp: ip });
  assert.equal((await ping('10.9.9.9')).status, 403);
  A.setCrews([{ id: 'cccccccccccccccc', name: '旧队', members: [{ id: 'eeeeeeeeeeeeeeee', nick: '旧同事', ip: '10.1.2.3', port: 18768 }] }]);
  const ok = await ping('10.1.2.3');
  assert.equal(ok.status, 200); assert.equal(ok.body.proto, 'hub-mate-v1');
  assert.equal((await ping('10.9.9.9')).status, 403);
  const log = fs.readFileSync(path.join(A.root, 'teammates', 'reject.log'), 'utf8');
  assert.match(log, /10\.9\.9\.9/);
});
