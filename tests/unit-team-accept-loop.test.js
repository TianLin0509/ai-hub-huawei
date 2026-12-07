'use strict';
// 验收闭环与消息治理（2026-12-06 从上游版本移植）：
//   交付自检——worktree 成员 --deliver 时 Hub 附 HEAD / 未提交改动 / 相对基线提交数，异常时回执带 warnings；
//   【待验收】——成员已回报、负责人 20 分钟没处理且大家都停着，叫醒负责人一次（首轮只登记不催）；
//   send --note 留言、cancel 撤回、allow 默认不叫醒（--wake 才叫醒）；CLI 参数与上游版本同名。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createTeamService, inspectWorktreeGit, deliveryCheck } = require('../main/team/service');
const { buildRequest } = require('../scripts/hub-team');

const SEC = 1000, MIN = 60 * SEC;

function harness(t, { inspect = null, worktree = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-accept-'));
  const w = { clock: { t: 1_800_000_000_000 }, sessions: new Map([['lead-0001', { id: 'lead-0001', title: '总控', kind: 'codeagent', cwd: dataDir, status: 'idle' }]]),
    busy: new Set(), sent: [], lastOut: new Map(), config: {} };
  let n = 0;
  const service = createTeamService({
    getHubDataDir: () => dataDir, getConfig: () => ({ team: w.config }), now: () => w.clock.t,
    isResumable: () => false,
    sessionManager: { getSession: id => w.sessions.get(id) || null, isAgentTurnActive: id => w.busy.has(id), getGroupChatLastActivity: id => w.lastOut.get(id) || 0 },
    logger: { warn() {} },
    createSession: async request => { const id = `member-${++n}xx`; const s = { id, kind: 'codeagent', title: request.opts.title, status: 'idle' }; w.sessions.set(id, s); return s; },
    submitPrompt: async (sessionId, text) => { w.sent.push({ sessionId, text }); return { ok: true }; },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => 'C:/hub/team/hub-team.cmd',
    ...(worktree ? { prepareWorktree: async () => worktree } : {}),
    ...(inspect ? { inspectWorktree: inspect } : {}),
  });
  t.after(async () => {
    service.freeze(); service.stop();
    await new Promise(r => setTimeout(r, 20));
    assert.equal(path.dirname(dataDir), os.tmpdir()); fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const h = { w, dataDir, service, ...w };
  h.settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); await service.flush('lead-0001'); } };
  h.readTeam = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'teams', 'lead-0001.json'), 'utf8'));
  h.msg = id => h.readTeam().messages.find(m => m.id === id);
  h.toLead = re => h.readTeam().messages.filter(m => m.to === 'lead' && m.from === 'hub' && re.test(m.text));
  h.sentTo = sid => w.sent.filter(s => s.sessionId === sid);
  return h;
}
async function members(h, count = 1) {
  const { planId } = await h.service.invoke('lead-0001', 'propose', { goal: 'g', members: Array.from({ length: count }, (_, i) => ({ role: 'r' + i, task: 't' + i })) });
  await h.service.decide({ leadSid: 'lead-0001', planId, approve: true });
  await h.settle();
  h.sent.length = 0;
}

// ---- CLI ----
test('CLI: send --note / cancel / allow --wake / pass --scope --ttl use the same names as upstream', () => {
  assert.deepEqual(buildRequest(['send', '--to', 'm1', '--note', '--message', '知会一下']).args, { to: 'm1', message: '知会一下', note: true, interrupt: false });
  assert.throws(() => buildRequest(['send', '--to', 'm1', '--note', '--wake', '--message', 'x']), /--note/);
  assert.throws(() => buildRequest(['send', '--to', 'lead', '--note', '--deliver', '--message', 'x']), /--note/);
  assert.deepEqual(buildRequest(['cancel', '--id', '12']), { action: 'cancel', args: { messageId: '12' } });
  assert.throws(() => buildRequest(['cancel']), /cancel --id/);
  assert.equal(buildRequest(['allow', '--a', 'm1', '--b', 'm2', '--wake']).args.wake, true);
  assert.equal(buildRequest(['allow', '--a', 'm1', '--b', 'm2']).args.wake, undefined);
  assert.deepEqual(buildRequest(['pass', '--to', 'm1', '--scope', 'GIT', '--ttl', '60']).args, { to: 'm1', scope: 'git', ttl: 60 });
  assert.deepEqual(buildRequest(['pass', '--to', 'm1']).args, { to: 'm1' });
  assert.throws(() => buildRequest(['pass', '--to', 'm1', '--scope', 'hub']), /del 或 git/);
  assert.throws(() => buildRequest(['pass', '--to', 'm1', '--ttl', '60']), /--ttl 只配合 --scope/);
  assert.throws(() => buildRequest(['pass', '--to', 'm1', '--scope', 'del', '--ttl', '0']), /分钟数/);
  assert.throws(() => buildRequest(['bogus']), /cancel/);
});

// ---- 交付自检 ----
test('delivery self-check: line for the lead, warnings for the member', () => {
  assert.equal(deliveryCheck(null), null);
  const clean = deliveryCheck({ head: 'abcdef12', branch: 'team/m1', dirtyCount: 0, ahead: 2 });
  assert.match(clean.line, /^【交付自检】worktree HEAD=abcdef12（team\/m1，相对基线 \+2 提交，树净）$/);
  assert.deepEqual(clean.warnings, []);
  const dirty = deliveryCheck({ head: 'abcdef12', branch: 'team/m1', dirtyCount: 3, ahead: 0 });
  assert.match(dirty.line, /【交付自检⚠】.*未提交改动 3 项/);
  assert.equal(dirty.warnings.length, 2);
  assert.match(dirty.warnings.join('\n'), /3 项未提交改动[\s\S]*0 个新提交/);
});

test('delivery self-check reads a real git worktree: HEAD, dirty files and commits ahead of base', async t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-selfcheck-'));
  t.after(() => { assert.equal(path.dirname(repo), os.tmpdir()); fs.rmSync(repo, { recursive: true, force: true }); });
  const git = (...args) => execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), '1');
  git('add', '.'); git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'team/m1');
  fs.writeFileSync(path.join(repo, 'a.txt'), '2'); git('commit', '-qam', 'work');
  fs.writeFileSync(path.join(repo, 'b.txt'), 'new');
  const info = await inspectWorktreeGit({ path: repo, base });
  assert.equal(info.head, git('rev-parse', 'HEAD').slice(0, 8));
  assert.equal(info.branch, 'team/m1');
  assert.equal(info.dirtyCount, 1);
  assert.equal(info.ahead, 1);
  assert.equal(await inspectWorktreeGit({ path: path.join(repo, 'no-such') }), null, '不是 worktree 根返回 null，不阻断交卷');
});

test('--deliver from a worktree member appends the self-check to the lead message and returns warnings to the member', async t => {
  const seen = [];
  const h = harness(t, { worktree: { path: 'D:/wt/m1', branch: 'team/m1', base: 'abc1234' },
    inspect: async wt => { seen.push(wt); return { head: 'deadbeef', branch: 'team/m1', dirtyCount: 2, ahead: 1 }; } });
  await members(h);
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：结果在 a.md，SHA deadbeef', deliver: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].path, 'D:/wt/m1');
  assert.match(r.warnings[0], /2 项未提交改动/);
  await h.settle();
  const lead = h.sentTo('lead-0001').map(s => s.text).join('\n');
  assert.match(lead, /【交付自检⚠】worktree HEAD=deadbeef（team\/m1，相对基线 \+1 提交，未提交改动 2 项/);
  // 不是交付就不查 git
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '进度：在跑' });
  assert.equal(seen.length, 1);
});

test('a failing self-check never blocks the delivery', async t => {
  const h = harness(t, { worktree: { path: 'D:/wt/m1', branch: 'team/m1', base: 'abc1234' }, inspect: async () => { throw Error('git 不在'); } });
  await members(h);
  const r = await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：结果在 a.md', deliver: true });
  assert.equal(r.status, 'queued');
  assert.equal(r.warnings, undefined);
  await h.settle();
  assert.doesNotMatch(h.sentTo('lead-0001').map(s => s.text).join('\n'), /交付自检/);
});

// ---- 【待验收】 ----
test('pending acceptance: a substantive reply left 20 minutes wakes the lead once, without a duplicate idle reminder', async t => {
  const h = harness(t);
  await members(h);
  h.service.watch(); // 首轮只登记
  h.clock.t += MIN;
  await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '把 b 也改了' });
  await h.settle();
  h.clock.t += MIN;
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '已改好，结论和证据在 D:/x/b.md', wake: true });
  await h.settle();
  h.clock.t += 19 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 0, '不到 20 分钟不催');
  h.clock.t += 2 * MIN; h.service.watch();
  const nudges = h.toLead(/【待验收】/);
  assert.equal(nudges.length, 1);
  assert.match(nudges[0].text, /m1（.*）的回报 #\d+ 已等你 2\d 分钟/);
  assert.notEqual(nudges[0].wake, false);
  assert.equal(h.toLead(/全队已空闲/).length, 0, '同一段不再报全队空转');
  await h.settle();
  h.clock.t += 30 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 1, '同一份回报只提醒一次');
});

test('pending acceptance skips: first run after upgrade, short acks, busy members, a lead re-ask and delivered members', async t => {
  const h = harness(t);
  await members(h, 2);
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '已改好，结论在 D:/x/a.md', wake: true });
  await h.service.invoke('member-2xx', 'send', { to: 'lead', message: '收到', wake: true });
  await h.settle();
  h.clock.t += 25 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 0, '升级首轮只登记已有证据');
  // 负责人又派了新活：球回到成员手里
  await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '再补一条测试' });
  await h.settle();
  await h.service.invoke('member-2xx', 'send', { to: 'lead', message: '收到' });
  await h.settle();
  h.clock.t += 25 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 0, '只回「收到」不算回报；成员欠动作不催负责人');
  // 交卷的成员由「交付即收工」处理，不进待验收
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：测试也补了，见 D:/x/t.md', deliver: true });
  await h.settle();
  h.w.busy.add('member-1xx');
  h.clock.t += 25 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 0);
});

// ---- send --note ----
test('--note: no wake, rides along with the next formal message, keeps the delivered flag; refused for a released member', async t => {
  const h = harness(t);
  await members(h);
  const note = await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '顺便知会：接口名改成 foo', note: true });
  assert.match(note.note, /不叫醒/);
  await h.settle();
  assert.equal(h.sentTo('member-1xx').length, 0, '留言不单独送');
  assert.equal(h.msg(note.messageId).state, 'queued');
  await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '正式任务：把 foo 实现了' });
  await h.settle();
  const got = h.sentTo('member-1xx');
  assert.equal(got.length, 1, '一次送达');
  assert.match(got[0].text, /留言[\s\S]*接口名改成 foo[\s\S]*正式任务/);
  // 已交卷的成员收到留言不清交卷标记
  h.sent.length = 0;
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：foo 好了，见 D:/x/foo.md', deliver: true });
  await h.settle();
  await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '看到了，晚点合', note: true });
  assert.ok(h.readTeam().members[0].deliveredAt, '留言不算返工');
  await assert.rejects(h.service.invoke('lead-0001', 'send', { to: 'm1', message: 'x', note: true, interrupt: true }), /--note 是留言/);
  await assert.rejects(h.service.invoke('member-1xx', 'send', { to: 'lead', message: 'x', note: true }), /负责人给成员留言/);
});

test('--note to a member that has left after delivering is refused with the next step', async t => {
  const h = harness(t);
  await members(h);
  await h.service.invoke('member-1xx', 'send', { to: 'lead', message: '交付：结果在 a.md', deliver: true });
  await h.settle();
  h.clock.t += 2 * MIN; h.service.watch();
  assert.equal(h.readTeam().members[0].status, 'dismissed');
  await assert.rejects(h.service.invoke('lead-0001', 'send', { to: 'm1', message: '知会', note: true }), /已离队.*去掉 --note/);
});

// ---- cancel ----
test('cancel: queued messages and their copies are withdrawn by sender or lead; sent ones cannot be; a cancelled delivery clears the flag', async t => {
  const h = harness(t);
  await members(h, 2);
  h.w.busy.add('member-1xx');
  const q = await h.service.invoke('lead-0001', 'send', { to: 'm1', message: '这条要撤' });
  await h.settle();
  await assert.rejects(h.service.invoke('member-2xx', 'cancel', { messageId: String(q.seq) }), /原发件人或负责人/);
  const r = await h.service.invoke('lead-0001', 'cancel', { messageId: String(q.seq) });
  assert.equal(r.state, 'cancelled');
  assert.equal(h.msg(q.messageId).state, 'cancelled');
  assert.equal((await h.service.invoke('lead-0001', 'cancel', { messageId: q.messageId })).alreadyCancelled, true);
  h.w.busy.delete('member-1xx');
  await h.settle();
  assert.equal(h.sentTo('member-1xx').length, 0, '撤回的不再送');
  const s = await h.service.invoke('lead-0001', 'send', { to: 'm2', message: '这条已送' });
  await h.settle();
  await assert.rejects(h.service.invoke('lead-0001', 'cancel', { messageId: String(s.seq) }), /已送达/);
  await assert.rejects(h.service.invoke('lead-0001', 'cancel', { messageId: '9999' }), /没有排队中的 #9999/);
  // 撤交付：负责人忙时交付排着队，成员自己撤回
  h.w.busy.add('lead-0001');
  const d = await h.service.invoke('member-2xx', 'send', { to: 'lead', message: '交付：见 D:/x/c.md', deliver: true });
  await h.settle();
  assert.ok(h.readTeam().members[1].deliveredAt);
  const c = await h.service.invoke('member-2xx', 'cancel', { messageId: d.messageId });
  assert.match(c.note, /交付已撤回/);
  assert.equal(h.readTeam().members[1].deliveredAt, undefined);
});

test('cancel withdraws the lead copy of a peer message too', async t => {
  const h = harness(t);
  await members(h, 2);
  await h.service.invoke('lead-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: true });
  h.w.busy.add('member-2xx'); h.w.busy.add('lead-0001');
  const p = await h.service.invoke('member-1xx', 'send', { to: 'm2', message: '接口按 foo 来' });
  const r = await h.service.invoke('member-1xx', 'cancel', { messageId: String(p.seq) });
  assert.equal(r.cancelledCopies, 1);
  assert.ok(h.readTeam().messages.filter(m => m.sourceId === p.messageId).every(m => m.state === 'cancelled'));
});

// ---- allow --wake ----
test('allow: notices are quiet by default and ride along; --wake delivers them right away', async t => {
  const h = harness(t);
  await members(h, 2);
  const quiet = await h.service.invoke('lead-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: true, reason: '对接口' });
  assert.equal(quiet.notified, 'note');
  await h.settle();
  assert.equal(h.sentTo('member-1xx').length + h.sentTo('member-2xx').length, 0, '默认不单独叫醒两人');
  await h.service.invoke('lead-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: false });
  const loud = await h.service.invoke('lead-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: true, wake: true });
  assert.equal(loud.notified, 'wake');
  await h.settle();
  assert.equal(h.sentTo('member-1xx').length, 1);
  assert.match(h.sentTo('member-1xx')[0].text, /开放了 m1 与 m2[\s\S]*收回了[\s\S]*开放了/, '之前攒着的留言随这次一起送');
});

test('pending acceptance skips sessions created by hub session new (via:hub); their replies come back through --watch', async t => {
  const h = harness(t);
  await members(h);
  h.w.sessions.set('seat-0001', { id: 'seat-0001', kind: 'claude', title: '单开', status: 'idle' });
  assert.equal(h.service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'seat-0001', kind: 'claude', title: '单开' }).memberId, 'm2');
  h.service.watch(); // 首轮只登记
  await h.service.invoke('lead-0001', 'send', { to: 'm2', message: '帮我核一处接口' });
  await h.settle();
  await h.service.invoke('seat-0001', 'send', { to: 'lead', message: '核完了，结论在 D:/x/r.md', wake: true });
  await h.settle();
  h.clock.t += 25 * MIN; h.service.watch();
  assert.equal(h.toLead(/【待验收】/).length, 0);
});
