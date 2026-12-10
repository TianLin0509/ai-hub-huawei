'use strict';
// 多级负责人树 · 第二家审查 r2 返工（2 个 P1、6 个 P2）的复现测试。
// 夹具见 tests/helpers/team-tree-harness.js（真实组队服务、树、hub 命令服务、临时目录）。每条撤掉修复就会失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness, threeLevels, PLAN } = require('./helpers/team-tree-harness');

const refusedOf = r => r.results?.[0]?.refused || '';

test('r2 P1-1 原负责人不能 hub session close 已移走、已移到顶层的会话（含它用 hub 命令建的）', async t => {
  const h = harness(t);
  for (const id of ['boss-a001', 'boss-b001', 'x-000001', 'y-000001']) h.add(id);
  h.team.attachSessions({ parentSid: 'boss-a001', sids: ['x-000001', 'y-000001'] });
  h.team.attachSessions({ parentSid: 'boss-b001', sids: ['x-000001'] }); // 移到 B
  h.team.detachSession({ sid: 'y-000001' }); // 移到顶层
  const moved = await h.hub.invoke('boss-a001', 'session-close', { id: 'x-000001', yes: true });
  assert.match(refusedOf(moved), /不是你名下的会话/, '已移走的不能关');
  const detached = await h.hub.invoke('boss-a001', 'session-close', { id: 'y-000001', yes: true });
  assert.match(refusedOf(detached), /不是你名下的会话/, '已移到顶层的不能关');
  // 谱系分支：A 用 hub 命令建的会话被移到顶层后，同样不再算 A 名下。
  const z = await h.hub.invoke('boss-a001', 'session-new', { task: '查日志', title: 'z' });
  h.team.detachSession({ sid: z.sessionId });
  const viaLineage = await h.hub.invoke('boss-a001', 'session-close', { id: z.sessionId, yes: true });
  assert.match(refusedOf(viaLineage), /不是你名下的会话/, '谱系只认从没进过树的');
  assert.deepEqual(h.closed, []);
});

test('r2 P1-2 只读成员不能 propose 招人，也不能 hub tree new-parent 新建负责人', async t => {
  const h = harness(t);
  for (const id of ['boss-0001', 'reader-0001', 'other-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'boss-0001', sids: ['reader-0001'] });
  h.team.teamOfLead('boss-0001').members.find(m => m.sid === 'reader-0001').access = 'read';
  await assert.rejects(h.team.invoke('reader-0001', 'propose', PLAN), /只读成员不能招人/);
  assert.equal(h.team.teamOfLead('reader-0001'), null, '没建出待批计划');
  await assert.rejects(h.hub.invoke('reader-0001', 'tree-new-parent', { title: 'x', goal: 'y', sessions: 'other-0001' }), /只读成员不能新建负责人/);
});

test('r2 P2-1 移动时等模型确认（waiting-model）的下行消息一并转到新上级队', async t => {
  const h = harness(t);
  for (const id of ['boss-a001', 'boss-b001', 'x-000001']) h.add(id);
  h.team.attachSessions({ parentSid: 'boss-a001', sids: ['x-000001'] });
  h.busy.add('x-000001');
  await h.team.invoke('boss-a001', 'send', { to: 'm1', message: '等模型确认的活' });
  const msg = h.team.teamOfLead('boss-a001').messages.find(m => m.text === '等模型确认的活');
  msg.state = 'waiting-model';
  h.team.attachSessions({ parentSid: 'boss-b001', sids: ['x-000001'] });
  assert.equal(msg.state, 'forwarded');
  assert.ok(h.team.teamOfLead('boss-b001').messages.some(m => m.fwdOf === msg.id && m.text.includes('等模型确认的活')));
});

test('r2 P2-2 建会话后层数复核失败：撤成员标记，并把会话号告诉负责人', async t => {
  const h = harness(t);
  for (const id of ['top-0001', 'mid-0001', 'boss-0001', 'tmp-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] });
  h.team.attachSessions({ parentSid: 'mid-0001', sids: ['tmp-0001'] });
  const p = await h.team.invoke('boss-0001', 'propose', PLAN);
  const open = h.hold();
  const deciding = h.team.decide({ leadSid: 'boss-0001', planId: p.planId, approve: true });
  await new Promise(r => setImmediate(r));
  h.team.teamOfLead('mid-0001').members.push({ memberId: 'm9', sid: 'boss-0001', status: 'active', kind: 'codeagent', title: 'boss', joinedAt: 1, moveSeq: 999 });
  await open();
  const res = await deciding;
  const made = [...h.sessions.values()].find(s => s.title === '查');
  assert.ok(made, '会话已建出');
  assert.equal(made.hubTeamMember, false, '撤掉成员标记');
  assert.ok(res.failed[0].includes(made.id), '提示里给出会话编号');
});

test('r2 P2-3 后端也拒终端会话与只读查看会话进树', async t => {
  const h = harness(t);
  h.add('boss-0001'); h.add('term-0001', { kind: 'cmd' }); h.add('ro-0001', { readOnly: true });
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: ['term-0001', 'ro-0001'] });
  assert.deepEqual(r.attached, []);
  assert.deepEqual(r.rejected.map(x => x.reason), ['终端会话不进负责人树', '只读查看的会话不进负责人树']);
});

test('r2 P2-4 顶层负责人 send --to lead：直接说「你在顶层，没有上级」', async t => {
  const h = harness(t);
  h.add('boss-0001'); h.add('kid-0001');
  h.team.attachSessions({ parentSid: 'boss-0001', sids: ['kid-0001'] });
  await assert.rejects(h.team.invoke('boss-0001', 'send', { to: 'lead', message: '做完了' }), /你在顶层，没有上级/);
});

test('r2 P2-5 交卷离队不清零防繁殖层数；移到顶层才按树清零', async t => {
  const h = harness(t);
  threeLevels(h);
  const z = await h.hub.invoke('mid-0001', 'session-new', { task: '查日志', title: 'z' });
  const rec = h.team.teamOfLead('mid-0001').members.find(m => m.sid === z.sessionId);
  Object.assign(rec, { status: 'dismissed', dismissReason: 'delivered', dismissedAt: Date.now() });
  await assert.rejects(h.hub.invoke(z.sessionId, 'session-new', { task: '离队后再开' }), /第 3 级/);
});

test('r2 P2-6 回自述请求的那条不按关键词叫醒上级（只有显式 --wake 才叫醒）', async t => {
  const h = harness(t, { briefWaitMs: 0 });
  h.add('boss-0001'); h.add('kid-0001');
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: ['kid-0001'] });
  assert.deepEqual(r.woken, ['kid-0001']);
  await h.settle(); // 自述请求送达
  await h.team.invoke('kid-0001', 'send', { to: 'lead', message: '自述：卡住 2 小时，卡在接口联调' });
  const self = h.msgs('boss-0001', m => m.text.includes('自述：卡住'))[0];
  assert.equal(self.wake, false, '自述不因「卡住」二字叫醒');
  await h.team.invoke('kid-0001', 'send', { to: 'lead', message: '后来又卡住了，求助' });
  assert.equal(h.msgs('boss-0001', m => m.text.includes('后来又卡住了'))[0].wake, true, '自述之后的紧急消息照常叫醒');
});

test('r2 复审 P2-a 自述请求还没送达时，成员发的紧急消息照常按紧急词叫醒', async t => {
  const h = harness(t, { briefWaitMs: 0 });
  h.add('boss-0001'); h.add('kid-0001');
  h.busy.add('kid-0001'); // 忙着，自述请求还在排队
  h.team.attachSessions({ parentSid: 'boss-0001', sids: ['kid-0001'] });
  const ask = h.msgs('boss-0001', m => m.selfReport && !m.passive)[0];
  assert.notEqual(ask.state, 'sent');
  await h.team.invoke('kid-0001', 'send', { to: 'lead', message: '生产库连不上，卡住了，求助' });
  assert.equal(h.msgs('boss-0001', m => m.text.includes('生产库连不上'))[0].wake, true);
});

test('r2 复审 P2-b X 由 A 经 hub 建出、移到 B、从 B 交卷离队后，A 不能再关它', async t => {
  const h = harness(t);
  h.add('boss-a001'); h.add('boss-b001');
  const x = await h.hub.invoke('boss-a001', 'session-new', { task: '查日志', title: 'x' });
  h.team.attachSessions({ parentSid: 'boss-b001', sids: [x.sessionId] });
  const rec = h.team.teamOfLead('boss-b001').members.find(m => m.sid === x.sessionId);
  Object.assign(rec, { status: 'dismissed', dismissReason: 'delivered', dismissedAt: 1_900_000_000_000 }); // 晚于在 A 的移走记录
  const r = await h.hub.invoke('boss-a001', 'session-close', { id: x.sessionId, yes: true });
  assert.match(r.results?.[0]?.refused || '', /不是你名下的会话/);
  assert.deepEqual(h.closed, []);
});
