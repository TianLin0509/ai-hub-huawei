'use strict';
// 防繁殖（负责人树最多 3 级、顶层是第 1 级；每小时 8 个、失败退名额）、忙时排队与空闲送达、等回复、操作键幂等、送达失败告知发送方。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubCliService } = require('../core/hub-cli/service');
const directory = require('../core/hub-session-directory');

function harness(t, { config = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-11-28T12:00:00Z');
  const live = new Map(), known = [], busy = new Set(), finals = new Map(), sent = [], created = [], resumed = [];
  const add = (id, extra = {}) => { const s = { id, kind: 'codeagent', title: id, cwd: dir, status: 'idle', ...extra }; live.set(id, s); return s; };
  add('lead-0001', { title: '负责人' });
  add('worker-0002', { title: '干活的' });
  add('assist-0004', { purpose: 'company-assistant', title: '助理问答' });
  add('room-0005', { meetingId: 'm1', title: '群聊成员' });
  add('shell-0006', { kind: 'powershell', title: '终端' });
  known.push({ hubId: 'sleep-0007', kind: 'codeagent', title: '休眠的', cwd: dir, updatedAt: clock - 1000 });
  const rows = [{ id: 'pool-a', label: 'A', usable: true, models: ['GLM-5.2', 'MiniMax-M2.7'], defaultModel: 'GLM-5.2' },
    { id: 'pool-b', label: 'B', usable: false, models: ['GLM-5.2'], unavailableReason: '暂停中' },
    { id: 'personal', label: '个人', usable: true, models: ['GLM-5.2'], defaultModel: 'GLM-5.2' }];
  const team = { member: { memberId: 'm1' } };
  let createFail = null, sendResult = () => ({ ok: true });
  const deps = {
    getSession: id => live.get(id) || null,
    getSessionMetadata: id => live.get(id) || known.find(k => k.hubId === id) || null,
    getAllSessions: () => [...live.values()],
    listKnownSessions: () => known.map(k => ({ ...k, id: k.hubId })),
    isAgentTurnActive: id => busy.has(id),
    createSession: async (kind, opts) => { if (createFail) throw createFail; created.push({ kind, opts }); const s = add(`new-${created.length}-xxxx`, { title: opts.title, cwd: opts.cwd }); return { ...s, fixedModel: opts.model || 'GLM-5.2' }; },
    sendPrompt: async (id, text) => { sent.push({ id, text }); return sendResult(id, text); },
    resumeSession: async id => { resumed.push(id); const k = known.find(x => x.hubId === id); if (k) add(id, { title: k.title }); },
    readFinals: id => finals.get(id) || [],
    lastFinal: id => (finals.get(id) || []).at(-1) || null,
    listAccounts: () => ({ recommendedId: 'pool-a', rows }),
    teamOfMember: id => id === 'member-0008' ? team : null,
    teamOfLead: id => id === 'lead-0001' ? {} : null,
    getCards: () => [{ sessionId: 'worker-0002', cardPath: 'D:\\x\\进展卡.md', goal: '目标', done: 1, total: 3, plain: { status: '进行中' }, stale: false }],
  };
  const svc = createHubCliService({ dataDir: dir, deps, getConfig: () => config, now: () => clock, tickMs: 0, logger: { warn() {} } });
  return { svc, dir, live, known, busy, finals, sent, created, resumed, rows, add, deps,
    advance: ms => { clock += ms; }, setCreateFail: e => { createFail = e; }, setSend: fn => { sendResult = fn; } };
}

test('callers: only CodeAgent sessions; the assistant, group members and unknown sessions are refused', async t => {
  const h = harness(t);
  await assert.rejects(h.svc.invoke('assist-0004', 'sessions'), /不能使用 hub 命令/);
  await assert.rejects(h.svc.invoke('room-0005', 'sessions'), /不能使用 hub 命令/);
  await assert.rejects(h.svc.invoke('shell-0006', 'sessions'), /只对 CodeAgent 会话和组队成员开放/);
  await assert.rejects(h.svc.invoke('ghost', 'sessions'), /不是本 Hub 打开的会话/);
  await assert.rejects(h.svc.invoke('lead-0001', 'nope'), /未知动作/);
});

test('sessions: the special-session list is kept — assistant, group members and terminals are never listed, read or messaged', async t => {
  const h = harness(t);
  const ids = (await h.svc.invoke('lead-0001', 'sessions', { all: true })).sessions.map(s => s.id);
  assert.ok(ids.includes('worker-0002') && ids.includes('sleep-0007'));
  for (const hidden of ['lead-0001', 'assist-0004', 'room-0005', 'shell-0006']) assert.ok(!ids.includes(hidden), hidden);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'shell-0006', message: 'dir' }), /找不到会话/, 'a terminal would run the text as a command');
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'assist-0004', message: 'x' }), /找不到会话/);
  await assert.rejects(h.svc.invoke('worker-0002', 'session-send', { to: 'worker-0002', message: 'x' }), /不能发给自己/);
  assert.equal(h.sent.length, 0);
});


test('session new: CodeAgent only, pool or personal account, model must be one the account has; task is tagged with the sender', async t => {
  const h = harness(t);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: 'x', account: 'pool-z' }), /不在号池里/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: 'x', account: 'pool-b' }), /不可用：暂停中/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: 'x', account: 'pool-a', model: 'claude-opus' }), /没有模型「claude-opus」/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: '  ' }), /任务为空/);
  const r = await h.svc.invoke('lead-0001', 'session-new', { task: '写一份报告', model: 'MiniMax-M2.7', title: '报告' });
  assert.equal(r.ok, true); assert.equal(r.account, 'pool-a'); assert.equal(r.model, 'MiniMax-M2.7'); assert.equal(r.depth, 2); assert.equal(r.taskDelivered, true);
  assert.equal(h.created[0].kind, 'codeagent');
  assert.deepEqual([h.created[0].opts.codeagentAccount, h.created[0].opts.codeagentPoolPick, h.created[0].opts.model, h.created[0].opts.codeagentModelPick, h.created[0].opts.openInBackground], ['pool', 'pool-a', 'MiniMax-M2.7', true, true]);
  assert.match(h.sent[0].text, /^【来自会话 负责人（lead-000）】.*不是用户本人/s);
  assert.match(h.sent[0].text, /写一份报告$/);
  const p = await h.svc.invoke('lead-0001', 'session-new', { task: 'y', account: 'personal' });
  assert.equal(h.created[1].opts.codeagentAccount, 'personal'); assert.equal(p.account, 'personal');
  const listed = (await h.svc.invoke('lead-0001', 'sessions', {})).sessions.find(s => s.id === r.sessionId);
  assert.equal(listed.createdBy, 'lead-000');
});

test('anti-proliferation: 3 tree levels (top is level 1, team members level 2), 8 per hour per caller, failed creates give the slot back', async t => {
  const h = harness(t);
  const first = await h.svc.invoke('lead-0001', 'session-new', { task: 'a' });
  const second = await h.svc.invoke(first.sessionId, 'session-new', { task: 'b' });
  assert.equal(second.depth, 3);
  await assert.rejects(h.svc.invoke(second.sessionId, 'session-new', { task: 'c' }), /负责人树的第 3 级（顶层是第 1 级），最多 3 级/);
  h.add('member-0008', { title: '成员' });
  const m = await h.svc.invoke('member-0008', 'session-new', { task: 'd' });
  assert.equal(m.depth, 3);
  await assert.rejects(h.svc.invoke(m.sessionId, 'session-new', { task: 'e' }), /最多 3 级/);
  h.setCreateFail(Error('CodeAgent 没起来'));
  await assert.rejects(h.svc.invoke('worker-0002', 'session-new', { task: 'f' }), /CodeAgent 没起来/);
  h.setCreateFail(null);
  for (let i = 0; i < 8; i++) await h.svc.invoke('worker-0002', 'session-new', { task: 'g' + i });
  await assert.rejects(h.svc.invoke('worker-0002', 'session-new', { task: 'h' }), /每小时最多建 8 个/);
  h.advance(3600 * 1000 + 1);
  assert.equal((await h.svc.invoke('worker-0002', 'session-new', { task: 'i' })).ok, true);
});

test('config hubCli can tighten the limits', async t => {
  const h = harness(t, { config: { hubCli: { maxDepth: 2, createsPerHour: 1 } } });
  const a = await h.svc.invoke('lead-0001', 'session-new', { task: 'a' });
  await assert.rejects(h.svc.invoke(a.sessionId, 'session-new', { task: 'b' }), /第 2 级（顶层是第 1 级），最多 2 级/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: 'c' }), /每小时最多建 1 个/);
});

test('operation key: retrying with the same key never creates or sends twice', async t => {
  const h = harness(t);
  const [a, b] = await Promise.all([h.svc.invoke('lead-0001', 'session-new', { task: 'x', operationKey: 'k1' }), h.svc.invoke('lead-0001', 'session-new', { task: 'x', operationKey: 'k1' })]);
  assert.equal(a.sessionId, b.sessionId); assert.equal(h.created.length, 1);
  const again = await h.svc.invoke('lead-0001', 'session-new', { task: 'x', operationKey: 'k1' });
  assert.equal(again.repeated, true); assert.equal(h.created.length, 1);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: 'hi', operationKey: 'k2' });
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: 'hi', operationKey: 'k2' });
  assert.equal(h.sent.filter(s => s.id === 'worker-0002').length, 1);
});

test('session send: idle gets it now; busy is queued and delivered after the turn ends; closed sessions are resumed first', async t => {
  const h = harness(t);
  assert.equal((await h.svc.invoke('lead-0001', 'session-send', { to: 'worker', message: '你好' })).status, 'sent');
  assert.match(h.sent.at(-1).text, /【来自会话 负责人（lead-000）】[\s\S]*你好$/);
  h.busy.add('worker-0002');
  const q = await h.svc.invoke('lead-0001', 'session-send', { to: '干活的', message: '排队这条' });
  assert.equal(q.status, 'queued');
  const before = h.sent.length;
  await h.svc.tick();
  assert.equal(h.sent.length, before, 'still busy: not delivered, not interrupted');
  h.busy.delete('worker-0002');
  await h.svc.tick();
  assert.match(h.sent.at(-1).text, /排队这条$/);
  await h.svc.tick();
  assert.equal(h.sent.filter(s => /排队这条/.test(s.text)).length, 1, 'delivered once');
  assert.equal((await h.svc.invoke('lead-0001', 'session-send', { to: 'sleep-0007', message: '醒醒' })).status, 'sent');
  assert.deepEqual(h.resumed, ['sleep-0007']);
});

test('queued messages: 24h expiry and repeated delivery failure are reported back to the sender', async t => {
  const h = harness(t);
  h.busy.add('worker-0002');
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '过期' });
  h.advance(24 * 3600 * 1000 + 1);
  await h.svc.tick();
  await h.svc.tick();
  assert.ok(h.sent.some(s => s.id === 'lead-0001' && /没有送达：排队超过 24 小时/.test(s.text)));
  h.busy.delete('worker-0002');
  h.add('flaky-0009', { title: '不稳的' });
  h.busy.add('flaky-0009');
  await h.svc.invoke('lead-0001', 'session-send', { to: 'flaky-0009', message: '失败三次' });
  h.busy.delete('flaky-0009');
  h.setSend(id => id === 'flaky-0009' ? { ok: false, notSent: true, error: '输入框不可用' } : { ok: true });
  for (let i = 0; i < 4; i++) await h.svc.tick();
  assert.ok(h.sent.some(s => s.id === 'lead-0001' && /没有送达：输入框不可用/.test(s.text)));
});

test('watch: the next reply of the target comes back to the caller as a summary', async t => {
  const h = harness(t);
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }]);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: '做完告诉我', watch: true });
  await h.svc.tick();
  assert.ok(!h.sent.some(s => s.id === 'lead-0001'), 'no reply yet');
  h.finals.set('worker-0002', [{ id: 'f1', text: '旧回答' }, { id: 'f2', text: '新回答：' + 'x'.repeat(900) }]);
  await h.svc.tick();
  await h.svc.tick();
  const back = h.sent.find(s => s.id === 'lead-0001');
  assert.match(back.text, /【hub 回报】你盯着的会话「干活的」（worker-0）回复了（前 800 字/);
  assert.ok(back.text.length < 1100);
});

test('session read: progress card and the last replies (at most 5)', async t => {
  const h = harness(t);
  h.finals.set('worker-0002', Array.from({ length: 7 }, (_, i) => ({ id: 'f' + i, text: '回答' + i, timestamp: i })));
  const r = await h.svc.invoke('lead-0001', 'session-read', { id: 'worker-0002', tail: 9 });
  assert.equal(r.card.goal, '目标'); assert.equal(r.card.total, 3);
  assert.deepEqual(r.replies.map(x => x.text), ['回答2', '回答3', '回答4', '回答5', '回答6']);
  const none = await h.svc.invoke('lead-0001', 'session-read', { id: 'sleep-0007' });
  assert.equal(none.card, null); assert.match(none.note, /没有在维护进展卡/);
});

test('session new reports honestly when the task could not be handed over', async t => {
  const h = harness(t);
  h.setSend(() => ({ ok: false, notSent: true, error: 'CLI 没就绪' }));
  const r = await h.svc.invoke('lead-0001', 'session-new', { task: 'x' });
  assert.equal(r.ok, true); assert.equal(r.taskDelivered, false); assert.match(r.note, /任务没送达（CLI 没就绪）/);
});

// 审查 m11 阻断 1：接外部消息代答的数字分身、后台 AI 任务等无人值守会话不能调用，也不能被列、读、发话；
// 休眠态的侧栏登记不带 autonomous，按用途认。
test('unattended background sessions (digital avatar, background AI tasks) cannot call hub, and are not listed, read or messaged even when dormant', async t => {
  const h = harness(t);
  h.add('avatar-0010', { purpose: 'avatar-agent', autonomous: true, title: '数字分身' });
  h.add('cai-0011', { purpose: 'company-ai', autonomous: true, title: '后台任务' });
  h.add('auto-0012', { autonomous: true, title: '无人值守' });
  h.add('hidden-0013', { hiddenFromSidebar: true, title: '不显示' });
  h.known.push({ hubId: 'avatar-sleep-0014', kind: 'codeagent', purpose: 'avatar-agent', title: '休眠分身', updatedAt: 1 },
    { hubId: 'cai-sleep-0015', kind: 'codeagent', purpose: 'company-ai', title: '休眠后台任务', updatedAt: 1 });
  for (const sid of ['avatar-0010', 'cai-0011', 'auto-0012', 'hidden-0013']) {
    await assert.rejects(h.svc.invoke(sid, 'sessions'), /无人值守的后台会话/, sid);
    await assert.rejects(h.svc.invoke(sid, 'session-read', { id: 'worker-0002' }), /无人值守的后台会话/, sid);
    await assert.rejects(h.svc.invoke(sid, 'session-send', { to: 'worker-0002', message: 'x' }), /无人值守的后台会话/, sid);
    await assert.rejects(h.svc.invoke(sid, 'session-new', { task: 'x' }), /无人值守的后台会话/, sid);
  }
  const ids = (await h.svc.invoke('lead-0001', 'sessions', { all: true })).sessions.map(s => s.id);
  for (const hidden of ['avatar-0010', 'cai-0011', 'auto-0012', 'hidden-0013', 'avatar-sleep-0014', 'cai-sleep-0015']) {
    assert.ok(!ids.includes(hidden), hidden);
    await assert.rejects(h.svc.invoke('lead-0001', 'session-read', { id: hidden }), /找不到会话/, hidden);
    await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: hidden, message: 'x' }), /找不到会话/, hidden);
  }
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.resumed, [], 'dormant background sessions are never woken');
});

test('operation keys are scoped per caller and action; a failed send leaves no watch; a failed create gives back exactly one slot', async t => {
  const h = harness(t, { config: { hubCli: { createsPerHour: 2 } } });
  const a = await h.svc.invoke('lead-0001', 'session-new', { task: 'a', operationKey: 'step1' });
  const b = await h.svc.invoke('worker-0002', 'session-new', { task: 'b', operationKey: 'step1' });
  assert.notEqual(a.sessionId, b.sessionId, 'another caller using the same key still gets its own session');
  const s = await h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: 'hi', operationKey: 'step1' });
  assert.equal(s.status, 'sent', 'same key for another action is not a repeat');
  h.setSend(id => id === 'worker-0002' ? { ok: false, notSent: true, error: '输入框不可用' } : { ok: true });
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'worker-0002', message: 'x', watch: true }), /输入框不可用/);
  assert.equal(h.svc._state().watches.length, 0);
  h.setSend(() => ({ ok: true }));
  h.setCreateFail(Error('起不来'));
  await assert.rejects(h.svc.invoke('worker-0002', 'session-new', { task: 'c' }), /起不来/);
  h.setCreateFail(null);
  assert.equal((await h.svc.invoke('worker-0002', 'session-new', { task: 'd' })).ok, true, 'the failed one was refunded');
  await assert.rejects(h.svc.invoke('worker-0002', 'session-new', { task: 'e' }), /每小时最多建 2 个/);
});

test('accounts lists pool rows with their own models', async t => {
  const h = harness(t);
  const a = await h.svc.invoke('lead-0001', 'accounts');
  assert.equal(a.recommendedId, 'pool-a');
  assert.deepEqual(a.rows.find(r => r.id === 'pool-a').models, ['GLM-5.2', 'MiniMax-M2.7']);
  assert.equal(a.rows.find(r => r.id === 'pool-b').usable, false);
});

test('CLI parsing: subcommands, files, flags, team pass-through', () => {
  const { buildRequest } = require('../scripts/hub');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-args-'));
  const file = path.join(dir, 'task.md');
  fs.writeFileSync(file, '\uFEFF第一行\n第二行', 'utf8');
  const n = buildRequest(['session', 'new', '--task-file', file, '--account', 'pool-a', '--model', 'GLM-5.2', '--watch', '--key', 'k']);
  assert.deepEqual(n, { action: 'session-new', args: { task: '第一行\n第二行', operationKey: 'k', watch: true, account: 'pool-a', model: 'GLM-5.2' }, timeoutMs: 180000 });
  assert.equal(buildRequest(['session', 'send', '--to', 'abc', '--message', 'hi']).args.to, 'abc');
  assert.deepEqual(buildRequest(['sessions', '--all']).args, { query: '', status: '', all: true });
  assert.equal(buildRequest(['session', 'read', '--id', 'x', '--tail', '3']).args.tail, 3);
  assert.equal(buildRequest(['team', 'status']).team.action, 'status');
  assert.equal(buildRequest([]).help, true);
  assert.throws(() => buildRequest(['session', 'new']), /用法/);
  assert.throws(() => buildRequest(['bogus']), /不认识/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('/api/hub uses the same per-session identity check as the team command', async () => {
  const { handleTeamRequest } = require('../main/team/route');
  const tokenFor = sid => require('node:crypto').createHash('sha256').update(sid).digest('hex');
  const service = { invoke: async (sid, action) => ({ sid, action }) };
  assert.equal((await handleTeamRequest({ parsed: { sessionId: 'lead-0001', token: 'h', teamToken: 'f'.repeat(64), action: 'sessions' }, hookToken: 'h', teamTokenFor: tokenFor, service })).statusCode, 403);
  const ok = await handleTeamRequest({ parsed: { sessionId: 'lead-0001', token: 'h', teamToken: tokenFor('lead-0001'), action: 'sessions' }, hookToken: 'h', teamTokenFor: tokenFor, service });
  assert.deepEqual(ok, { statusCode: 200, body: { result: { sid: 'lead-0001', action: 'sessions' } } });
  const off = await handleTeamRequest({ parsed: { sessionId: 'lead-0001', token: 'h', teamToken: tokenFor('lead-0001') }, hookToken: 'h', teamTokenFor: tokenFor, service: null, unavailable: 'hub 命令服务没有启动' });
  assert.deepEqual(off, { statusCode: 503, body: { error: 'hub 命令服务没有启动' } });
});

// 团队 tab v2：队友子命令、来访会话一律拒、队友回复送回发问会话（忙时排队、有效期 7 天）。
test('teammates: visitor sessions are refused; mates / mate-ask / mate-status go to the teammates service; replies are delivered or queued', async t => {
  const h = harness(t);
  h.add('visit-0009', { purpose: 'teammate-visitor', title: '队友 → 默认分身' });
  const calls = [];
  h.deps.teammates = () => ({
    directory: () => ({ ok: true, mates: [{ id: 'abcdef0123456789', name: '队友甲' }] }),
    send: async req => { calls.push(req); return { ok: true, mid: 'm'.repeat(24), state: 'delivered' }; },
    status: req => ({ ok: true, records: [], req }),
  });
  for (const action of ['mates', 'mate-ask', 'mate-status', 'sessions', 'session-send']) {
    await assert.rejects(h.svc.invoke('visit-0009', action, { to: 'x', text: 'y', message: 'y' }), /队友来访会话不能使用 hub 命令/);
  }
  assert.equal((await h.svc.invoke('lead-0001', 'mates')).mates.length, 1);
  const r = await h.svc.invoke('lead-0001', 'mate-ask', { to: '队友甲', text: '问一下', operationKey: 'k1' });
  assert.equal(r.state, 'delivered');
  const again = await h.svc.invoke('lead-0001', 'mate-ask', { to: '队友甲', text: '问一下', operationKey: 'k1' });
  assert.equal(again.repeated, true, '同一操作键只发一次');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fromSessionId, 'lead-0001');
  await h.svc.invoke('lead-0001', 'mate-tell', { to: '队友甲', text: '告知' });
  assert.equal(calls[1].type, 'tell');
  assert.equal((await h.svc.invoke('lead-0001', 'mate-status', {})).req.fromSessionId, 'lead-0001');
  // 送回：空闲直接送；忙时排队，7 天内空闲再送
  const d1 = await h.svc.deliver({ sessionId: 'lead-0001', text: '【队友回复】甲' });
  assert.equal(d1.state, 'sent');
  h.busy.add('worker-0002');
  const d2 = await h.svc.deliver({ sessionId: 'worker-0002', text: '【队友回复】乙' });
  assert.equal(d2.state, 'queued');
  h.advance(25 * 3600 * 1000);
  h.busy.delete('worker-0002');
  await h.svc.tick();
  assert.ok(h.sent.some(x => x.id === 'worker-0002' && x.text === '【队友回复】乙'), '超过 24 小时仍按 7 天有效期送达');
});
