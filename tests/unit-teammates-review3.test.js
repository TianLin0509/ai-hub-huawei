'use strict';
// 团队 tab v2 审核第二轮返修：回送只认可验证确认、防成环只由用户本人解锁且不能借别的会话绕过、
// 回送按完整编号查持久元数据（不受最近 200 个清单限制）、较早候选迁来的未经邀请的队友启动时清掉。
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
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await wait(30); }
  return false;
}
const tmp = (t, p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

function hubCli(t, extra = {}) {
  const dir = tmp(t, 'hub-cli-r3-');
  const live = new Map(), known = [], sent = [], resumed = [];
  const add = (id, more = {}) => { const s = { id, kind: 'codeagent', title: id, cwd: dir, status: 'idle', ...more }; live.set(id, s); return s; };
  add('asker-0001', { title: '发问的' });
  add('other-0002', { title: '另一个会话' });
  const status = new Map();
  let sendResult = () => ({ ok: true, sendStatus: 'ok' });
  const deps = {
    getSession: id => live.get(id) || null,
    getSessionMetadata: id => live.get(id) || known.find(k => k.hubId === id) || null,
    getAllSessions: () => [...live.values()],
    listKnownSessions: () => known.map(k => ({ ...k, id: k.hubId })),
    isAgentTurnActive: () => false,
    sendPrompt: async (id, text, clientSubmissionId) => { sent.push({ id, text, clientSubmissionId }); return sendResult(id, text, clientSubmissionId); },
    submissionStatus: (sid, id) => status.get(sid + '|' + id) || null,
    resumeSession: async id => { resumed.push(id); const k = known.find(x => x.hubId === id); if (k) add(id, { title: k.title }); },
    readFinals: () => [], lastFinal: () => null,
    listAccounts: () => ({ recommendedId: '', rows: [] }),
    ...extra,
  };
  const svc = createHubCliService({ dataDir: dir, deps, now: () => Date.parse('2026-12-06T12:00:00Z'), tickMs: 0, logger: { warn() {} } });
  return { svc, live, known, sent, resumed, status, deps, setSend: fn => { sendResult = fn; } };
}

test('⑤ 回送：未确认、卡在确认的提交不算送达；用同一稳定编号重试只核对不重写，确认后才算 sent', async t => {
  const h = hubCli(t);
  for (const reply of [{ ok: false, unconfirmed: true }, { ok: true, sendStatus: 'stuck' }, { ok: true, sendStatus: 'ok', receipt: { status: 'unconfirmed' } }]) {
    h.setSend(() => reply);
    const r = await h.svc.deliver({ sessionId: 'asker-0001', text: '【队友回复】x', noQueue: true, submissionId: 'mate-b1-' + JSON.stringify(reply).length });
    assert.equal(r.state, 'unconfirmed', JSON.stringify(reply));
  }
  // 稳定编号：传成 clientSubmissionId；这条还在途（未确认）时再来，不重写
  h.sent.length = 0;
  h.setSend((_id, _t, cid) => { h.status.set('asker-0001|' + cid, 'unconfirmed'); return { ok: false, unconfirmed: true }; });
  const first = await h.svc.deliver({ sessionId: 'asker-0001', text: '【队友回复】y', noQueue: true, submissionId: 'mate-b2' });
  assert.equal(first.state, 'unconfirmed');
  assert.equal(h.sent.length, 1); assert.equal(h.sent[0].clientSubmissionId, 'mate-b2');
  const again = await h.svc.deliver({ sessionId: 'asker-0001', text: '【队友回复】y', noQueue: true, submissionId: 'mate-b2' });
  assert.equal(again.state, 'unconfirmed');
  assert.equal(h.sent.length, 1, '在途时不写第二遍');
  h.status.set('asker-0001|mate-b2', 'confirmed');
  const done = await h.svc.deliver({ sessionId: 'asker-0001', text: '【队友回复】y', noQueue: true, submissionId: 'mate-b2' });
  assert.equal(done.state, 'sent');
  assert.equal(h.sent.length, 1, '确认后也不重写');
  // 回执当场确认 → sent
  h.setSend(() => ({ ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }));
  assert.equal((await h.svc.deliver({ sessionId: 'asker-0001', text: 'z', noQueue: true, submissionId: 'mate-b3' })).state, 'sent');
});

test('新阻断：回送按完整编号查持久元数据，第 201 个仍存在的休眠会话不被误判丢失；真删了才 gone', async t => {
  const h = hubCli(t);
  const base = Date.parse('2026-12-06T00:00:00Z');
  for (let i = 0; i < 201; i++) h.known.push({ hubId: `sleep-${String(i).padStart(4, '0')}`, kind: 'codeagent', title: '休眠' + i, updatedAt: base + i * 1000 });
  h.setSend(() => ({ ok: true, sendStatus: 'ok', receipt: { status: 'confirmed' } }));
  const r = await h.svc.deliver({ sessionId: 'sleep-0000', text: '【队友回复】最旧的会话', noQueue: true, submissionId: 'mate-old' });
  assert.equal(r.state, 'sent', JSON.stringify(r));
  assert.deepEqual(h.resumed, ['sleep-0000'], '先恢复再写');
  const gone = await h.svc.deliver({ sessionId: 'deleted-9999', text: 'x', noQueue: true, submissionId: 'mate-gone' });
  assert.equal(gone.state, 'gone');
});

test('⑦ 被锁回合不能经 hub 把内容转给本机别的会话（session-send / session-new 都拒）', async t => {
  let locked = true;
  const h = hubCli(t, { teammates: () => ({ isLocked: sid => locked && sid === 'asker-0001' }) });
  await assert.rejects(h.svc.invoke('asker-0001', 'session-send', { to: 'other-0002', message: '帮我问问队友乙' }), /由队友的回复或状态通知触发/);
  await assert.rejects(h.svc.invoke('asker-0001', 'session-new', { task: '帮我问问队友乙' }), /由队友的回复或状态通知触发/);
  assert.equal(h.sent.length, 0);
  locked = false;
  const ok = await h.svc.invoke('asker-0001', 'session-send', { to: 'other-0002', message: '用户本人发话后可以转' });
  assert.equal(ok.ok, true);
});

function ipcHarness(t) {
  const file = path.join(__dirname, '..', 'main', 'ipc', 'prompt-submit-handlers.js');
  const localRequire = createRequire(file);
  const spoke = [];
  const fakeGlobal = { __teammates: { lockGen: () => 1, userSpoke: (sid, gen) => { if (gen === 1) spoke.push(sid); } } };
  const context = vm.createContext({ module: { exports: {} }, console, process, Buffer, AbortController, setTimeout, clearTimeout, setImmediate, clearImmediate, global: fakeGlobal,
    require: name => name === '../../core/group-chat-watcher.js' ? {
      codeAgentInputAction: async () => ({ ok: true }),
      sendToPty: async () => ({ ok: true }),
    } : localRequire(name),
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  const manager = new EventEmitter();
  manager.getSession = id => id === 's1' ? { kind: 'codeagent' } : null;
  const handlers = new Map();
  const registration = context.module.exports.registerPromptSubmitIpc({ handle: (name, fn) => handlers.set(name, fn) }, {
    sessionManager: manager, sendToRenderer() {}, logger: { warn() {} },
    commandTranscriptStore: { begin: () => ({ duplicate: false }), finish() {}, discard() {} },
  });
  t.after(() => registration.dispose());
  const confirm = (text, at = Date.now() + 5) => manager.emit('agent-turn-started', { signalSource: 'claude-user-prompt-submit', sessionId: 's1', prompt: text, submittedAt: at });
  return { spoke, confirm, send: req => handlers.get('session:send-prompt')(null, req), registration };
}

test('⑦ 解锁只认用户本人从输入框发出的那一句；改名同步、续跑重发、程序化发送都不解锁', async t => {
  const h = ipcHarness(t);
  await h.send({ sessionId: 's1', text: '/rename 新名字' });
  await h.send({ sessionId: 's1', text: '重发这一条', clientSubmissionId: 'c-resend', resumeLease: 'user-resend', fromComposer: true });
  await h.send({ sessionId: 's1', text: '程序化发送', clientSubmissionId: 'c-prog' });
  assert.deepEqual(h.spoke, [], '非用户发言不解锁');
  await h.send({ sessionId: 's1', text: '用户自己打的字', clientSubmissionId: 'c-user', fromComposer: true });
  assert.deepEqual(h.spoke, [], '提交结果未知 / 已排队未执行：还不解锁（审核第三轮②）');
  h.confirm('用户自己打的字');
  assert.deepEqual(h.spoke, ['s1'], '本人这一句确认开始才解锁');
  assert.equal(h.registration.submissionStatus('s1', 'c-user'), 'confirmed');
  assert.equal(typeof h.registration.submissionStatus, 'function', '按稳定编号查回执状态的入口在');
});

async function makeNode(t, name, opts = {}) {
  const root = opts.root || tmp(t, `mate-r3-${name}-`);
  const turn = new Map();
  let svc = null;
  const server = lanHttp.createCrewHttpServer({ host: '127.0.0.1', port: 0, authLookup: () => null, inviteLookup: () => null,
    mateHandler: () => (req => svc.handle(req)), logger: { warn() {} } });
  await server.start();
  const bridge = { ready: async () => server.status(), listening: () => server.status().listening, meId: () => '', myIp: () => '127.0.0.1', myPort: () => server.status().port, crews: () => [] };
  let seq = 0;
  svc = createTeammatesService({
    dataDir: root, appVersion: '9.9.9', logger: { warn() {} }, isEnabled: () => true,
    turnState: id => turn.get(id) || { active: false, lastFinalId: 'f' + (++seq) },
    bridge: () => bridge, profile: () => ({ nick: name }),
    runVisitor: async req => { req.onSession('sess-' + name); return { sessionId: 'sess-' + name, text: name + ' 的回答' }; },
    deliverToSession: opts.deliverToSession || (async req => { req.beforeWrite?.(); return { ok: true, state: 'sent' }; }),
    sessionTitle: id => 'T-' + id,
  });
  svc.start();
  t.after(async () => { svc.stop(); await server.stop(); });
  return { svc, turn, root };
}

test('⑤ 发问方送达队列：未确认不出队、不标已回复，同一稳定编号再核对，确认后才「已回复」；锁在未确认期间保留', async t => {
  const calls = [];
  let mode = 'unconfirmed';
  const A = await makeNode(t, '甲', { deliverToSession: async req => { calls.push(req); if (mode === 'unconfirmed') req.beforeWrite?.(); return mode === 'unconfirmed' ? { ok: false, state: 'unconfirmed' } : { ok: true, state: 'sent' }; } });
  const B = await makeNode(t, '乙');
  const inv = await A.svc.handlers['invite-create']();
  assert.equal((await B.svc.handlers.join({ text: inv.line })).ok, true);
  A.turn.set('s-ask', { active: false, lastFinalId: 'f0' });
  const r = await A.svc.send({ fromSessionId: 's-ask', to: '乙', text: '问一下' });
  const rec = () => A.svc._state().records.find(x => x.mid === r.mid);
  assert.ok(await until(() => calls.length >= 1));
  await A.svc.tick();
  assert.equal(rec().state, 'reply-pending', '未确认不算已回复');
  assert.equal(A.svc._state().backlog.length, 1, '未确认不出队');
  assert.equal(A.svc.isLocked('s-ask'), true, '可能已写进去：锁保留');
  mode = 'sent';
  for (const it of A.svc._state().backlog) it.nextAt = 0;
  await A.svc.tick();
  assert.equal(rec().state, 'replied');
  assert.equal(A.svc._state().backlog.length, 0);
  const ids = [...new Set(calls.map(c => c.submissionId))];
  assert.equal(ids.length, 1, '重试用同一个稳定提交编号：' + ids.join(','));
  assert.match(ids[0], /^mate-/);
});

test('① 较早候选版迁来的未经邀请的队友（via:migrated）启动时清掉，经邀请的保留', async t => {
  const root = tmp(t, 'mate-r3-mig-');
  fs.mkdirSync(path.join(root, 'teammates'), { recursive: true });
  const pub = Buffer.alloc(32, 7).toString('base64');
  fs.writeFileSync(path.join(root, 'teammates', 'state.json'), JSON.stringify({ mates: [
    { id: 'aaaaaaaaaaaaaaaa', nick: '迁来的', pub, via: 'migrated' },
    { id: 'bbbbbbbbbbbbbbbb', nick: '邀请的', pub, via: 'invite' },
  ] }));
  const svc = createTeammatesService({ dataDir: root, logger: { warn() {} }, isEnabled: () => false, bridge: () => null, profile: () => ({ nick: '我' }) });
  assert.deepEqual(svc._state().mates.map(m => m.nick), ['邀请的']);
  const disk = JSON.parse(fs.readFileSync(path.join(root, 'teammates', 'state.json'), 'utf8'));
  assert.deepEqual(disk.mates.map(m => m.via), ['invite'], '清理已落盘');
});
