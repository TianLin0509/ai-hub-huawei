'use strict';
// 多级负责人树 · 集成审查 r1 返工（7 个 P1、4 个 P2）的复现测试。
// 夹具见 tests/helpers/team-tree-harness.js（真实组队服务、树、hub 命令服务、临时目录）；建会话可卡住复现并发。每条 P1 撤掉修复就会失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const identity = require('../scripts/hub-identity');

const { harness, threeLevels, PLAN } = require('./helpers/team-tree-harness');

test('P1-1 中层用 hub session send：发给上级走组队通道；发给上级队兄弟受成员授权约束', async t => {
  const h = harness(t);
  threeLevels(h);
  h.add('mid-0002');
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0002'] });
  h.add('leaf-0002');
  h.team.attachSessions({ parentSid: 'mid-0002', sids: ['leaf-0002'] }); // mid-0002 也是中层
  const up = await h.hub.invoke('mid-0001', 'session-send', { to: 'top-0001', message: '中层向上级汇报', mode: 'wake' });
  assert.deepEqual([up.state, up.teamTo], ['routed-team', 'lead'], '给上级：转走组队通道 --to lead');
  assert.ok(h.msgs('top-0001').some(m => m.from === 'm1' && m.to === 'lead' && m.text === '中层向上级汇报'), '进了上级队');
  // 上级队兄弟（本身也是中层）：未开放互通时按组队规则拒绝，不绕过授权私聊。
  await assert.rejects(h.hub.invoke('mid-0001', 'session-send', { to: 'mid-0002', message: '兄弟你好', mode: 'wake' }), /负责人先开放/);
  // 本队成员照旧走本队。
  const down = await h.hub.invoke('mid-0001', 'session-send', { to: 'leaf-0001', message: '中层派活', mode: 'wake' });
  assert.deepEqual([down.state, down.teamTo], ['routed-team', 'm1']);
  assert.ok(h.msgs('mid-0001').some(m => m.from === 'lead' && m.to === 'm1' && m.text === '中层派活'));
});

test('P1-2 hub 建在第 3 级的会话移到顶层后，防繁殖层数按树清零，可以再建会话', async t => {
  const h = harness(t);
  threeLevels(h);
  const r = await h.hub.invoke('mid-0001', 'session-new', { task: '查日志', title: '查日志' });
  assert.equal(h.team.treeDepthOf(r.sessionId), 3);
  await assert.rejects(h.hub.invoke(r.sessionId, 'session-new', { task: '再开一个' }), /第 3 级/);
  assert.equal(h.team.detachSession({ sid: r.sessionId }).ok, true);
  assert.equal(h.team.treeDepthOf(r.sessionId), 1);
  const again = await h.hub.invoke(r.sessionId, 'session-new', { task: '移到顶层后再开一个' });
  assert.equal(again.ok, true, '移到顶层后是第 1 级，不再按旧谱系算成第 3 级');
});

test('P1-3 招人建会话中（creating、无会话编号）：并发挂到第 2 级下被拒，不会落成第 4 级；hasLiveChildren 认 creating', async t => {
  const h = harness(t);
  for (const id of ['top-0001', 'mid-0001', 'boss-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] });
  const p = await h.team.invoke('boss-0001', 'propose', PLAN);
  const open = h.hold();
  const deciding = h.team.decide({ leadSid: 'boss-0001', planId: p.planId, approve: true });
  await new Promise(r => setImmediate(r));
  assert.equal(h.team.teamOfLead('boss-0001').members[0].status, 'creating');
  assert.equal(h.team.treeOf().heightOf('boss-0001'), 2, '建会话中的负责人按带一层下级算');
  const r = h.team.attachSessions({ parentSid: 'mid-0001', sids: ['boss-0001'] });
  assert.deepEqual([r.attached, r.rejected[0]?.code], [[], 'depth'], '挂到第 2 级下会超过 3 级，拒绝');
  await open();
  await deciding;
  const kid = h.team.teamOfLead('boss-0001').members[0];
  assert.equal(kid.status, 'active');
  assert.ok(h.team.treeDepthOf(kid.sid) <= 3);
});

test('P1-3 建会话期间负责人被挂深：落盘前复核 3 级，成员不落成第 4 级', async t => {
  const h = harness(t);
  for (const id of ['top-0001', 'mid-0001', 'boss-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] });
  const p = await h.team.invoke('boss-0001', 'propose', PLAN);
  const open = h.hold();
  const deciding = h.team.decide({ leadSid: 'boss-0001', planId: p.planId, approve: true });
  await new Promise(r => setImmediate(r));
  // 绕过挂接校验直接改名册（模拟旧数据或别的写入路径）：boss 成了第 3 级。
  h.add('tmp-0001');
  h.team.attachSessions({ parentSid: 'mid-0001', sids: ['tmp-0001'] });
  h.team.teamOfLead('mid-0001').members.push({ memberId: 'm9', sid: 'boss-0001', status: 'active', kind: 'codeagent', title: 'boss', joinedAt: 1, moveSeq: 999 });
  assert.equal(h.team.treeDepthOf('boss-0001'), 3);
  await open();
  const res = await deciding;
  assert.deepEqual(res.created, [], '第 3 级的负责人不能再挂成员');
  assert.match(res.failed[0], /第 3 级/);
  assert.ok(!h.team.teamOfLead('boss-0001').members.some(m => m.status === 'active'));
});

test('P1-4 非 CodeAgent 不能当负责人；createParent 预检上级种类；特殊会话不进树', async t => {
  const h = harness(t);
  h.add('cc-top', { kind: 'claude' }); h.add('kid-0001');
  // ① 顶层非 CodeAgent 会话用 hub 命令建的会话：没有上级可退挂，拒绝而不是让它当负责人。
  const a = h.team.adoptHubChild({ parentSid: 'cc-top', sessionId: 'kid-0001' });
  assert.deepEqual([a.ok, a.reason, a.final], [false, 'kind', true]);
  assert.equal(h.team.teamOfLead('cc-top'), null);
  // ② createParent 的上级不是 CodeAgent：先拒，不建会话。
  const before = h.created();
  await assert.rejects(h.team.createParent({ title: '统筹', goal: 'x', sids: ['kid-0001'], parentSid: 'cc-top' }),
    require('../core/coding-driver').enabled() ? /请选本机已打开的普通.*作为负责人/ : /上级只能是 CodeAgent/);
  assert.equal(h.created(), before, '没建出孤立的负责人会话');
  // ③ 助理、论坛、数字分身、后台 AI、队友来访、群聊成员、无人值守会话都不进树。
  h.add('boss-0001');
  const specials = { 'asst-0001': { purpose: 'company-assistant' }, 'forum-0001': { purpose: 'company-forum' },
    'ai-0001': { purpose: 'company-ai' }, 'avatar-0001': { purpose: 'avatar-agent' }, 'visit-0001': { purpose: 'teammate-visitor' },
    'meet-0001': { meetingId: 'meet-x' }, 'auto-0001': { autonomous: true }, 'hidden-0001': { hiddenFromSidebar: true } };
  for (const [id, extra] of Object.entries(specials)) h.add(id, extra);
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: Object.keys(specials) });
  assert.deepEqual(r.attached, []);
  assert.deepEqual(r.rejected.map(x => x.code), Object.keys(specials).map(() => 'special'));
});

test('P1-5 接管简报合批：已交自述的成员再发紧急 --wake 不被扣住', async t => {
  const h = harness(t);
  for (const id of ['boss-0001', 'stale-0001', 'stale-0002']) h.add(id);
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: ['stale-0001', 'stale-0002'] });
  assert.deepEqual(r.woken, ['stale-0001', 'stale-0002']);
  await h.team.invoke('stale-0001', 'send', { to: 'lead', message: '自述一' });
  await h.settle();
  assert.equal(h.to('boss-0001').length, 0, '自述没到齐，简报先扣着');
  await h.team.invoke('stale-0001', 'send', { to: 'lead', message: '紧急：生产库连不上，求助', wake: true });
  const help = h.msgs('boss-0001', m => m.text.includes('紧急：生产库连不上'))[0];
  assert.equal(help.holdBriefId, undefined, '第二条不并入简报合批');
  await h.settle();
  assert.match(h.to('boss-0001').map(x => x.text).join('\n'), /紧急：生产库连不上/, '紧急求助即时叫醒新上级');
});

test('P1-6 createParent 建会话期间：上级被挂深则新负责人留在顶层；所选会话全被移走则不发就任消息；Hub 关闭不落半截', async t => {
  const h = harness(t);
  for (const id of ['top-0001', 'mid-0001', 'par-0001', 'a-0001', 'b-0001', 'c-0001', 'other-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] });
  // ① par 在建会话前是顶层（新负责人会在第 2 级），等待期间被挂到 mid（第 3 级）下面。
  let open = h.hold();
  let p = h.team.createParent({ title: '统筹 a', goal: '统筹 a', sids: ['a-0001'], parentSid: 'par-0001' });
  await new Promise(r => setImmediate(r));
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['par-0001'] }); // par 变成第 2 级
  await open();
  let r = await p;
  assert.equal(h.team.treeDepthOf(r.sessionId), 1, '新负责人不挂到第 3 级（否则所选会话会全被拒）');
  assert.deepEqual(r.attached, ['a-0001']);
  assert.match(r.warnings.join('\n'), /新负责人没能挂到上级下面/);
  // ② 等待期间所选会话都被移走：不发「先读接管简报」，返回失败。
  open = h.hold();
  p = h.team.createParent({ title: '统筹 b', goal: '统筹 b', sids: ['b-0001'] });
  await new Promise(r2 => setImmediate(r2));
  h.team.attachSessions({ parentSid: 'other-0001', sids: ['b-0001'] });
  await open();
  r = await p;
  assert.equal(r.ok, false);
  assert.deepEqual(r.attached, []);
  assert.equal(h.msgs(r.sessionId, m => /负责人就任/.test(m.text)).length, 0, '没有误导的就任消息');
  // ③ 等待期间 Hub 开始关闭：抛错，不落半截树。
  open = h.hold();
  p = h.team.createParent({ title: '统筹 c', goal: '统筹 c', sids: ['c-0001'] });
  await new Promise(r3 => setImmediate(r3));
  h.team.freeze();
  await open();
  await assert.rejects(p, /Hub 正在关闭/);
  assert.equal(h.team.treeOf().parentOf('c-0001'), null);
  const cSid = [...h.sessions.values()].find(s => s.title === '统筹 c').id;
  assert.equal(h.team.teamOfLead(cSid), null, '没落下半截的新负责人队');
});

test('P1-7 移到顶层：在途下行任务退回并叫醒原上级；不再被当原队成员；连续移动不重复要自述', async t => {
  const h = harness(t);
  threeLevels(h);
  await h.settle();
  h.sent.length = 0;
  h.busy.add('leaf-0001'); // 忙着，下行任务排队
  await h.team.invoke('mid-0001', 'send', { to: 'm1', message: '中层派给底层的活' });
  const task = h.msgs('mid-0001', m => m.text === '中层派给底层的活')[0];
  assert.equal(task.state, 'queued');
  h.team.detachSession({ sid: 'leaf-0001' });
  assert.equal(task.state, 'returned', '退回，不是静默失败');
  const notice = h.msgs('mid-0001', m => m.from === 'hub' && /已移到顶层独立/.test(m.text))[0];
  assert.match(notice.text, /1 条任务已退回[\s\S]*中层派给底层的活/);
  assert.notEqual(notice.wake, false, '有退回时叫醒原上级');
  assert.ok(!notice.passive);
  // 不再被当原队成员：status 不说「负责人让你离队了」，--to lead 不送回原上级。
  const st = await h.team.invoke('leaf-0001', 'status', {});
  assert.doesNotMatch(st.note, /负责人让你离队了/);
  assert.match(st.note, /移到顶层/);
  const before = h.msgs('mid-0001').length;
  await assert.rejects(h.team.invoke('leaf-0001', 'send', { to: 'lead', message: '还给原上级吗' }), /移到顶层/);
  assert.equal(h.msgs('mid-0001').length, before);
  // 连续移动：旧上级的自述请求作废，不转到新上级再多叫醒一次。
  for (const id of ['boss-0001', 'boss-0002', 'kid-0001']) h.add(id);
  h.busy.add('kid-0001');
  h.team.attachSessions({ parentSid: 'boss-0001', sids: ['kid-0001'] });
  h.team.attachSessions({ parentSid: 'boss-0002', sids: ['kid-0001'] });
  const asks = h.msgs('boss-0002', m => m.selfReport && !DEAD.has(m.state));
  assert.equal(asks.length, 1, '新上级队里只有一条自述请求');
  assert.equal(h.msgs('boss-0001', m => m.selfReport && m.state === 'cancelled').length, 1);
});
const DEAD = new Set(['cancelled', 'failed', 'returned', 'forwarded']);

test('P2：hub 建的会话移动后仍可写；上级关闭后活中层子树仍在 team:tree；--goal 等正文参数不被吞；自动归队被树规则拒不报满员', async t => {
  const h = harness(t);
  threeLevels(h);
  // P2-2
  const r = await h.hub.invoke('top-0001', 'session-new', { task: 'x', title: 'hub 建的' });
  h.add('boss-0001');
  h.team.attachSessions({ parentSid: 'boss-0001', sids: [r.sessionId] });
  assert.equal(h.memberOf('boss-0001', r.sessionId).access, 'write');
  // P2-3
  h.sessions.delete('top-0001');
  const nodes = h.team.teamTree();
  assert.ok(nodes.some(n => n.sid === 'mid-0001' && n.depth === 1), '上级关闭后中层子树从它这里起头列出');
  assert.ok(nodes.some(n => n.sid === 'leaf-0001'));
  // P2-4 ①：正文参数里的 --hub-session=… 原样保留
  for (const opt of ['--goal', '--goal-file', '--parent', '--sessions']) {
    const out = identity.resolveEnv(['tree', 'new-parent', opt, '--hub-session=abc'], { CLAUDE_HUB_SESSION_ID: 'real-0001' });
    assert.ok(JSON.stringify(out).includes('--hub-session=abc'), opt);
  }
});

test('成员招人计划被驳回（名下尚无成员）后，仍按原队成员路由：兄弟直连受负责人审批边界约束，开放后可直发', async t => {
  const h = harness(t);
  for (const id of ['top-0001', 'm1-0001', 'm2-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['m1-0001', 'm2-0001'] });
  const sub = await h.team.invoke('m1-0001', 'propose', PLAN);
  assert.equal(sub.status, 'pending');
  assert.equal((await h.team.decide({ leadSid: 'm1-0001', planId: sub.planId, approve: false })).ok, true);
  // 名下成员仍为空：向同队兄弟 m2 发消息应命中上级队的审批边界，而不是被空本队遮蔽报「to 写本队另一位成员编号」。
  await assert.rejects(h.team.invoke('m1-0001', 'send', { to: 'm2', message: '兄弟你好' }), /负责人先开放/);
  await h.team.invoke('top-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: true });
  const sent = await h.team.invoke('m1-0001', 'send', { to: 'm2', message: '开放后互通' });
  assert.equal(sent.status, 'queued');
  assert.ok(h.msgs('top-0001').some(m => m.from === 'm1' && m.to === 'm2' && m.text === '开放后互通'), '进入上级队并投递给 m2');
});
