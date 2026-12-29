'use strict';
// 多级负责人树（2026-12-10 移植）：真实 createTeamService + 真实 tree + 真实 hub 命令服务 + 临时数据目录，
// 只桩会话管理器、建会话和提交。覆盖：三级挂接与拒绝（成环、超 3 级）、移动与移顶层、IPC 形状、
// 中层 lead/mN 路由与三档消息、--deliver 后中层不休眠、接管简报少叫醒（新鲜/不新鲜/已完结）与 10 分钟合并、
// 新负责人只叫醒一次、hub tree（卡片模式 --hub-session）、hub session new 在第 3 级、成员招人成为中层。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTeamService } = require('../main/team/service');
const { createHubCliService } = require('../core/hub-cli/service');
const { registerTeamIpc } = require('../main/ipc/team-handlers');
const hubCmd = require('../scripts/hub');
const identity = require('../scripts/hub-identity');

const HOUR = 3600 * 1000;

function harness(t, { briefWaitMs, config = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-tree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = 1_800_000_000_000;
  const sessions = new Map(), sent = [], suspended = [], cards = [], finals = new Map(), busy = new Set();
  const add = (id, extra = {}) => { const s = { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle', ...extra }; sessions.set(id, s); return s; };
  let made = 0;
  const sessionManager = {
    getSession: id => sessions.get(id) || null, getAllSessions: () => [...sessions.values()],
    isAgentTurnActive: id => busy.has(id), getGroupChatLastActivity: () => 0,
    updateSessionMeta: (id, fields) => Object.assign(sessions.get(id) || {}, fields),
    suspendSession: id => { suspended.push(id); return { ok: true }; },
  };
  const team = createTeamService({
    company: true, getHubDataDir: () => dir, getConfig: () => config, now: () => clock, sessionManager,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => path.join(dir, 'hub-team.cmd'),
    createSession: async ({ kind, opts }) => add(opts.id || `new-${++made}-xxxx`, { kind, title: opts.title, cwd: opts.cwd || dir, created: opts }),
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; },
    ...(briefWaitMs !== undefined ? { briefWaitMs } : {}),
  });
  const hubSent = [];
  const hub = createHubCliService({ dataDir: dir, getConfig: () => ({}), now: () => clock, tickMs: 0, logger: { warn() {} }, deps: {
    getSession: id => sessions.get(id) || null, getSessionMetadata: id => sessions.get(id) || null,
    getAllSessions: () => [...sessions.values()], listKnownSessions: () => [], isAgentTurnActive: id => busy.has(id),
    createSession: async (kind, opts) => add(`hubnew-${++made}-xxxx`, { kind, title: opts.title, cwd: opts.cwd || dir }),
    sendPrompt: async (id, text) => { hubSent.push({ id, text }); return { ok: true }; },
    readFinals: id => finals.get(id) || [], lastFinal: id => (finals.get(id) || []).at(-1) || null,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', label: 'A', usable: true, models: ['GLM-5.2'], defaultModel: 'GLM-5.2' }] }),
    teamOfLead: id => team.teamOfLead(id), teamOfMember: id => team.teamOfMember(id),
    adoptHubChild: args => team.adoptHubChild(args), teamInvoke: (sid, action, args) => team.invoke(sid, action, args),
    getCards: () => cards, team: () => team,
  } });
  t.after(() => { team.freeze(); team.stop(); hub.stop(); });
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); for (const l of [...sessions.keys()]) await team.flush(l); } };
  // 进展卡：写到临时目录，按假时钟设修改时间（与 hub session read 同源的 getCards 快照）。
  const card = (sid, { heading = '给用户看', ageMs = 0, status = '顺利' } = {}) => {
    const file = path.join(dir, `card-${sid}.md`);
    fs.writeFileSync(file, `# 进展卡\n\n## ${heading}\n- 这件活：${sid} 的活\n- 状态：${status}\n\n## 当前位置\n- 做到第 2 步\n`, 'utf8');
    const at = (clock - ageMs) / 1000;
    fs.utimesSync(file, at, at);
    cards.push({ sessionId: sid, cardPath: file, plain: { status } });
  };
  const msgs = (lead, pred = () => true) => (team.teamOfLead(lead)?.messages || []).filter(pred);
  const to = sid => sent.filter(x => x.sid === sid);
  return { team, hub, dir, sessions, add, sent, hubSent, suspended, cards, finals, busy, settle, card, msgs, to,
    advance: ms => { clock += ms; }, now: () => clock };
}
// 三级：top → mid → leaf（都是 CodeAgent）。
function threeLevels(h) {
  for (const id of ['top-0001', 'mid-0001', 'leaf-0001']) h.add(id);
  assert.deepEqual(h.team.attachSessions({ parentSid: 'top-0001', sids: ['mid-0001'] }).attached, ['mid-0001']);
  assert.deepEqual(h.team.attachSessions({ parentSid: 'mid-0001', sids: ['leaf-0001'] }).attached, ['leaf-0001']);
}

test('三级挂接：成环与超过 3 级拒绝（人话），移动、移到顶层，team:tree 先序且与 hub tree show 一致', async t => {
  const h = harness(t);
  threeLevels(h);
  h.add('leaf-0002'); h.add('solo-0001');
  assert.deepEqual([1, 2, 3], ['top-0001', 'mid-0001', 'leaf-0001'].map(s => h.team.treeDepthOf(s)));
  const deep = h.team.attachSessions({ parentSid: 'leaf-0001', sids: ['leaf-0002'] });
  assert.equal(deep.ok, false);
  assert.equal(deep.rejected[0].code, 'depth');
  assert.match(deep.rejected[0].reason, /超过 3 级：目标在第 3 级/);
  const cyc = h.team.attachSessions({ parentSid: 'leaf-0001', sids: ['top-0001'] });
  assert.equal(cyc.rejected[0].code, 'cycle');
  assert.match(cyc.rejected[0].reason, /会成环/);
  assert.match(h.team.attachSessions({ parentSid: 'solo-0001', sids: ['top-0001'] }).rejected[0].reason, /超过 3 级：目标在第 1 级，被挂会话连同下级共 3 级/);
  // 非 CodeAgent 会话不能当上级。
  h.add('cc-0001', { kind: 'claude' });
  assert.match(h.team.attachSessions({ parentSid: 'cc-0001', sids: ['solo-0001'] }).rejected[0].reason,
    require('../core/coding-driver').enabled() ? /请选本机已打开的普通.*作为负责人/ : /负责人只能是 CodeAgent/);

  const nodes = h.team.teamTree();
  assert.deepEqual(nodes.map(n => [n.sid, n.parentSid, n.depth, n.isLead, n.memberId]),
    [['top-0001', null, 1, true, null], ['mid-0001', 'top-0001', 2, true, 'm1'], ['leaf-0001', 'mid-0001', 3, false, 'm1']]);
  for (const n of nodes) {
    assert.ok(['stuck', 'decision', 'work', 'wait', 'done'].includes(n.state5));
    for (const k of ['title', 'oneLine', 'lastActivityAt', 'detail', 'rollup']) assert.ok(k in n, k);
  }
  assert.deepEqual(Object.keys(nodes[0].rollup).sort(), ['decision', 'done', 'stuck', 'top', 'waiting', 'working']);
  const show = await h.hub.invoke('top-0001', 'tree-show', {});
  assert.deepEqual(show.nodes, h.team.teamTree(), 'hub tree show 与 team:tree 同一份数据');
  assert.match(show.text, /▸ \[\S+\] top-0001[\s\S]*\n  ▸ \[\S+\] mid-0001（mid-0001 m1）[\s\S]*\n    · \[\S+\] leaf-0001（leaf-000 m1）/);

  // 移动：leaf 从 mid 移到 top 下面，旧记录记为 moved，树里只有一个上级。
  const mv = h.team.attachSessions({ parentSid: 'top-0001', sids: ['leaf-0001'] });
  assert.deepEqual([mv.attached, mv.moved], [['leaf-0001'], ['leaf-0001']]);
  assert.equal(h.team.treeOf().parentOf('leaf-0001'), 'top-0001');
  assert.equal(h.team.teamOfLead('mid-0001').members[0].dismissReason, 'moved');
  // 移到顶层。
  assert.deepEqual(h.team.detachSession({ sid: 'leaf-0001' }), { ok: true, sid: 'leaf-0001', from: 'top-0001' });
  assert.equal(h.team.teamOfLead('top-0001').members.find(m => m.sid === 'leaf-0001' && m.status === 'dismissed').dismissReason, 'detached', '移到顶层的记录记为 detached');
  assert.equal(h.team.treeDepthOf('leaf-0001'), 1);
  assert.equal(h.team.detachSession({ sid: 'leaf-0001' }).already, true);
});

test('IPC：team:tree / attach-sessions / detach-session / create-parent 返回形状照接口约定', async t => {
  const h = harness(t);
  const handlers = new Map();
  registerTeamIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, () => h.team);
  for (const ch of ['team:tree', 'team:attach-sessions', 'team:detach-session', 'team:create-parent']) assert.ok(handlers.has(ch), ch);
  h.add('top-0001'); h.add('kid-0001'); h.add('kid-0002');
  const a = await handlers.get('team:attach-sessions')(null, { parentSid: 'top-0001', sids: ['kid-0001', 'nope-0001'] });
  assert.equal(a.ok, true);
  assert.equal(a.result.ok, true);
  assert.deepEqual(a.result.attached, ['kid-0001']);
  assert.deepEqual(a.result.moved, []);
  assert.deepEqual(Object.keys(a.result.rejected[0]).sort(), ['code', 'reason', 'sid']);
  assert.ok(Array.isArray(a.result.warnings));
  const tr = await handlers.get('team:tree')(null, {});
  assert.deepEqual(tr.result.map(n => n.sid), ['top-0001', 'kid-0001']);
  const sub = await handlers.get('team:tree')(null, { rootSid: 'kid-0001' });
  assert.deepEqual(sub.result.map(n => [n.sid, n.parentSid, n.depth]), [['kid-0001', 'top-0001', 2]]);
  const d = await handlers.get('team:detach-session')(null, { sid: 'kid-0001' });
  assert.deepEqual(d, { ok: true, result: { ok: true, sid: 'kid-0001', from: 'top-0001' } });
  const c = await handlers.get('team:create-parent')(null, { title: '统筹', goal: '把两件事做完', sids: ['kid-0001', 'kid-0002'] });
  assert.equal(c.ok, true);
  assert.equal(c.result.ok, true);
  assert.deepEqual(c.result.attached, ['kid-0001', 'kid-0002']);
  assert.equal(h.sessions.get(c.result.sessionId).kind, 'codeagent', '新负责人默认 CodeAgent');
  assert.equal(h.sessions.get(c.result.sessionId).created.codeagentAccount, 'pool', '走号池推荐账号');
  const bad = await handlers.get('team:attach-sessions')(null, { parentSid: '', sids: [] });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /sids 至少写一个/);
});

test('中层路由：--to lead 发给上级、--to mN 发给自己的成员；--wake / --note / --deliver 三级都通；上级队编号写「上#N」', async t => {
  const h = harness(t);
  threeLevels(h);
  await h.settle();
  h.sent.length = 0;
  // 顶层 → 中层（正式派活 + 留言）
  // 留言（--note）不叫醒，随下一条正式消息一起送：先留言、再派活。
  const note = await h.team.invoke('top-0001', 'send', { to: 'm1', message: '顶层给中层的留言', note: true });
  assert.match(note.note, /已留言给 m1/);
  await h.settle();
  assert.equal(h.to('mid-0001').length, 0, '留言不叫醒');
  await h.team.invoke('top-0001', 'send', { to: 'm1', message: '顶层派给中层的活' });
  // 中层 → 上级（--wake）与 中层 → 自己的成员（正式 + 留言）
  await h.team.invoke('mid-0001', 'send', { to: 'lead', message: '中层向顶层请示', wake: true });
  await h.team.invoke('mid-0001', 'send', { to: 'm1', message: '中层给底层的留言', note: true });
  await h.team.invoke('mid-0001', 'send', { to: 'm1', message: '中层派给底层的活' });
  // 底层 → 中层（--wake）
  await h.team.invoke('leaf-0001', 'send', { to: 'lead', message: '底层向中层请示', wake: true });
  assert.ok(h.msgs('top-0001').some(m => m.from === 'm1' && m.to === 'lead' && m.text === '中层向顶层请示'), '中层 --to lead 进上级队');
  assert.ok(h.msgs('mid-0001').some(m => m.from === 'lead' && m.to === 'm1' && m.text === '中层派给底层的活'), '中层 --to m1 进本队');
  assert.ok(h.msgs('mid-0001').some(m => m.from === 'm1' && m.to === 'lead' && m.text === '底层向中层请示'), '底层 --to lead 进中层队');
  await h.settle();
  const toMid = h.to('mid-0001').map(x => x.text).join('\n');
  assert.match(toMid, /顶层派给中层的活/);
  assert.match(toMid, /顶层给中层的留言/, '留言随正式消息一起送');
  assert.match(toMid, /上#\d+/, '中层收到上级队消息编号写成「上#N」');
  assert.match(toMid, /底层向中层请示/);
  assert.match(h.to('top-0001').map(x => x.text).join('\n'), /中层向顶层请示/);
  assert.match(h.to('leaf-0001').map(x => x.text).join('\n'), /中层派给底层的活[\s\S]*中层给底层的留言|中层给底层的留言[\s\S]*中层派给底层的活/);
  // read：上#N 只在上级队里找；#N 先本队。
  const upMsg = h.msgs('top-0001').find(m => m.text === '顶层派给中层的活');
  assert.equal((await h.team.invoke('mid-0001', 'read', { messageId: `上${upMsg.seq}` })).text, '顶层派给中层的活');
  // --deliver：底层交给中层、中层交给顶层，都叫醒上级。
  const d1 = await h.team.invoke('leaf-0001', 'send', { to: 'lead', message: '底层交卷', deliver: true });
  const d2 = await h.team.invoke('mid-0001', 'send', { to: 'lead', message: '中层交卷', deliver: true });
  assert.match(d1.note, /交付/); assert.match(d2.note, /交付/);
  assert.ok(h.msgs('mid-0001').some(m => m.deliver && m.text.startsWith('底层交卷')));
  assert.ok(h.msgs('top-0001').some(m => m.deliver && m.text.startsWith('中层交卷')));
  // status：中层看到自己的上级。
  const st = await h.team.invoke('mid-0001', 'status', {});
  assert.deepEqual([st.upstream.leadSid, st.upstream.you, st.upstream.depth], ['top-0001', 'm1', 2]);
});

test('--deliver 后：带着在队下级的中层不离队休眠；没有下级的底层照常离队休眠', async t => {
  const h = harness(t);
  threeLevels(h);
  await h.settle();
  await h.team.invoke('mid-0001', 'send', { to: 'lead', message: '中层交卷', deliver: true });
  await h.team.invoke('leaf-0001', 'send', { to: 'lead', message: '底层交卷', deliver: true });
  await h.settle();
  h.advance(5 * 60 * 1000);
  h.team.watch();
  const mid = h.team.teamOfLead('top-0001').members.find(m => m.sid === 'mid-0001');
  assert.equal(mid.status, 'active', '中层还带着下级：不离队');
  assert.ok(!h.suspended.includes('mid-0001'), '中层不休眠');
  const leaf = h.team.teamOfLead('mid-0001').members.find(m => m.sid === 'leaf-0001');
  assert.deepEqual([leaf.status, leaf.dismissReason], ['dismissed', 'delivered']);
  assert.ok(h.suspended.includes('leaf-0001'));
  // 下级都离队后，中层下一轮巡检照常离队休眠。
  await h.settle();
  h.advance(5 * 60 * 1000);
  h.team.watch();
  assert.equal(mid.status, 'dismissed');
  assert.ok(h.suspended.includes('mid-0001'));
});

test('接管简报少叫醒：2 小时内有进展的只留言、不新鲜的叫醒自述、已完结的不要求自述；新父会话等自述到齐只叫醒一次', async t => {
  const h = harness(t);
  for (const id of ['boss-0001', 'fresh-0001', 'stale-0001', 'done-0001']) h.add(id);
  h.card('fresh-0001', { ageMs: 1 * HOUR });
  h.card('stale-0001', { ageMs: 3 * HOUR, heading: '给负责人看' }); // 旧卡的「给…看」标题也认
  h.card('done-0001', { ageMs: 5 * HOUR, status: '已完成' });
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: ['fresh-0001', 'stale-0001', 'done-0001'] });
  assert.deepEqual([r.woken, r.noted.sort()], [['stale-0001'], ['done-0001', 'fresh-0001']]);
  assert.match(r.wakeSummary, /叫醒 1 个、留言 2 个；新负责人将在自述到齐或最多 10 分钟后合并叫醒一次/);
  const mid = sid => h.team.teamOfLead('boss-0001').members.find(m => m.sid === sid).memberId;
  const toKid = sid => h.msgs('boss-0001', m => m.to === mid(sid));
  for (const sid of ['fresh-0001', 'stale-0001', 'done-0001']) assert.ok(toKid(sid).some(m => /你的上级现在是「boss-0001」/.test(m.text) && m.passive), sid + ' 收到上级变更留言');
  assert.ok(toKid('stale-0001').some(m => m.selfReport && !m.passive), '不新鲜的：正式消息叫醒自述');
  assert.ok(toKid('fresh-0001').some(m => m.selfReport && m.passive), '新鲜的：自述请求改留言');
  assert.ok(!toKid('done-0001').some(m => m.selfReport), '已完结的：不要求自述');
  const brief = h.msgs('boss-0001', m => m.to === 'lead' && /接管简报/.test(m.text))[0];
  assert.match(brief.text, /进展卡·给用户看：[\s\S]*fresh-0001 的活/);
  assert.match(brief.text, /进展卡·给用户看：[\s\S]*stale-0001 的活/, '旧标题的进展卡同样读进简报');
  await h.settle();
  assert.equal(h.to('boss-0001').length, 0, '自述没到齐：新父会话先不叫醒');
  assert.equal(h.to('stale-0001').length, 1, '不新鲜的子会话被叫醒一次');
  assert.equal(h.to('fresh-0001').length, 0, '新鲜的子会话不叫醒');
  assert.equal(h.to('done-0001').length, 0, '已完结的子会话不叫醒');
  const self = await h.team.invoke('stale-0001', 'send', { to: 'lead', message: '自述：卡在接口联调 2 小时' });
  assert.doesNotMatch(self.note, /还在等其他子会话/, '它是最后一个，简报立刻放行');
  await h.settle();
  const got = h.to('boss-0001');
  assert.equal(got.length, 1, '新父会话只叫醒一次');
  assert.match(got[0].text, /接管简报[\s\S]*自述：卡在接口联调 2 小时|自述：卡在接口联调 2 小时[\s\S]*接管简报/);
});

test('接管简报合并最多等 10 分钟：自述没回也到点送出，并注明谁还没回', async t => {
  const h = harness(t);
  for (const id of ['boss-0001', 'stale-0001', 'stale-0002']) h.add(id);
  const r = h.team.attachSessions({ parentSid: 'boss-0001', sids: ['stale-0001', 'stale-0002'] });
  assert.deepEqual(r.woken, ['stale-0001', 'stale-0002']);
  await h.team.invoke('stale-0001', 'send', { to: 'lead', message: '自述一' });
  await h.settle();
  assert.equal(h.to('boss-0001').length, 0);
  h.advance(9 * 60 * 1000);
  h.team.tick();
  await h.settle();
  assert.equal(h.to('boss-0001').length, 0, '不到 10 分钟继续等');
  h.advance(61 * 1000);
  h.team.tick(); // 挂在组队服务已有的心跳上，不另起定时器
  await h.settle();
  const got = h.to('boss-0001');
  assert.equal(got.length, 1);
  assert.match(got[0].text, /等待自述已满 10 分钟，m2 暂未回复/);
  assert.match(got[0].text, /自述一/);
});

test('新建负责人：默认挂在调用方下面成为中层，就任消息含接管简报；需要自述的到齐前不叫醒它', async t => {
  const h = harness(t, { briefWaitMs: 60 * 1000 });
  for (const id of ['top-0001', 'a-0001', 'b-0001']) h.add(id);
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['a-0001', 'b-0001'] });
  h.card('b-0001', { ageMs: 10 * 60 * 1000 });
  await h.settle();
  h.sent.length = 0;
  const r = await h.hub.invoke('top-0001', 'tree-new-parent', { title: '子项目统筹', goal: '统筹 a 与 b', sessions: 'a-0001,b-0001' });
  assert.equal(r.ok, true);
  const np = r.sessionId;
  assert.equal(h.team.treeOf().parentOf(np), 'top-0001', '没写 --parent：挂在调用方下面');
  assert.deepEqual([h.team.treeDepthOf('a-0001'), h.team.treeDepthOf('b-0001')], [3, 3]);
  assert.deepEqual([r.woken, r.noted], [['a-0001'], ['b-0001']]);
  assert.ok(h.msgs('top-0001').some(m => /已新建中层负责人/.test(m.text) && m.passive), '上级收到一行抄送');
  await h.settle();
  assert.equal(h.to(np).length, 0);
  await h.team.invoke('a-0001', 'send', { to: 'lead', message: '自述 a' });
  await h.settle();
  const got = h.to(np);
  assert.equal(got.length, 1, '新负责人只叫醒一次');
  assert.match(got[0].text, /负责人就任[\s\S]*统筹 a 与 b/);
  assert.match(got[0].text, /自述 a/);
  // 只能动自己子树：top 的子树外的会话不能被统筹。
  h.add('other-0001');
  await assert.rejects(h.hub.invoke('top-0001', 'tree-new-parent', { title: 'x', goal: 'y', sessions: 'other-0001' }), /不在你的子树里/);
});

test('hub tree（卡片模式 --hub-session）：show / attach / detach 都能用，只能动自己子树', async t => {
  const h = harness(t);
  threeLevels(h);
  h.add('loose-0001'); h.add('other-0001'); h.add('otherkid-0001');
  h.team.attachSessions({ parentSid: 'other-0001', sids: ['otherkid-0001'] });
  const env = { CLAUDE_HUB_DATA_DIR: h.dir };
  identity.writeEndpoint(env, 45678);
  const calls = [];
  const post = async (req, e, opts) => {
    calls.push({ req, e, opts });
    try { return await h.hub.invoke(e.CLAUDE_HUB_SESSION_ID, req.action, req.args); } catch (error) { return { ok: false, error: error.message }; }
  };
  const run = async argv => { let out = ''; await hubCmd.main(argv, { env, out: s => { out += s; }, err: () => {}, post }); return out; };
  const shown = await run(['tree', 'show', '--hub-session', 'top-0001']);
  assert.equal(calls[0].e.CLAUDE_HUB_SESSION_ID, 'top-0001');
  assert.equal(calls[0].e.CLAUDE_HUB_SERVE_CLAIM, '1', '卡片模式：按 --hub-session 认领身份');
  assert.equal(calls[0].opts.path, '/api/hub');
  assert.match(shown, /top-0001[\s\S]*mid-0001[\s\S]*leaf-0001/);
  const json = JSON.parse(await run(['tree', 'show', '--id', 'mid-0001', '--json', '--hub-session', 'top-0001']));
  assert.deepEqual(json.nodes.map(n => n.sid), ['mid-0001', 'leaf-0001']);
  // 自己的子树：可以把 leaf 挪到自己名下；子树外的会话（别人的下级、顶层独立会话）拒绝。
  const moved = JSON.parse(await run(['tree', 'attach', '--parent', 'top-0001', '--sessions', 'leaf-0001,otherkid-0001,loose-0001', '--hub-session', 'top-0001']));
  assert.deepEqual(moved.attached, ['leaf-0001']);
  assert.deepEqual(moved.rejected.map(x => x.sid).sort(), ['loose-0001', 'otherkid-0001']);
  assert.match(moved.rejected[0].reason, /不在你的子树里/);
  // 中层不能动上级的会话，也不能挪自己。
  const midTry = JSON.parse(await run(['tree', 'detach', '--id', 'leaf-0001', '--hub-session', 'mid-0001']));
  assert.match(midTry.error, /不在你的子树里/);
  const self = JSON.parse(await run(['tree', 'detach', '--id', 'mid-0001', '--hub-session', 'mid-0001']));
  assert.match(self.error, /不能把自己移到顶层/);
  const det = JSON.parse(await run(['tree', 'detach', '--id', 'leaf-0001', '--hub-session', 'top-0001']));
  assert.deepEqual([det.ok, det.from], [true, 'top-0001']);
  assert.throws(() => hubCmd.buildRequest(['tree', 'attach', '--parent', 'x']), /用法：hub tree attach/);
  assert.match(hubCmd.HELP, /hub tree new-parent/);
});

test('hub session new：第 3 级拒绝（人话）；中层建的会话挂在它名下，上级收到一行抄送（不叫醒）', async t => {
  const h = harness(t);
  threeLevels(h);
  await h.settle();
  h.sent.length = 0;
  await assert.rejects(h.hub.invoke('leaf-0001', 'session-new', { task: '再开一个' }), /负责人树的第 3 级（顶层是第 1 级），最多 3 级/);
  const r = await h.hub.invoke('mid-0001', 'session-new', { task: '帮我查日志', title: '查日志' });
  assert.equal(r.ok, true);
  assert.deepEqual([r.team.leadSid, r.depth], ['mid-0001', 3]);
  assert.equal(h.team.treeDepthOf(r.sessionId), 3);
  const copy = h.msgs('top-0001', m => /用 hub 命令建了/.test(m.text));
  assert.equal(copy.length, 1);
  assert.deepEqual([copy[0].passive, copy[0].wake], [true, false]);
  await h.settle();
  assert.equal(h.to('top-0001').length, 0, '抄送不叫醒上级');
  // 退回路径：最底层的会话经组队服务收编新会话时，挂到它的上级名下。
  h.add('late-0001');
  const fb = h.team.adoptHubChild({ parentSid: 'leaf-0001', sessionId: 'late-0001', title: '晚到的' });
  assert.deepEqual([fb.leadSid, fb.fallback], ['mid-0001', true]);
});

test('成员招人：CodeAgent 成员成为中层、上级收到抄送；第 3 级与非 CodeAgent 成员给人话报错', async t => {
  const h = harness(t);
  threeLevels(h);
  h.add('cc-0001', { kind: 'claude' });
  h.team.attachSessions({ parentSid: 'top-0001', sids: ['cc-0001'] });
  const plan = { goal: '拆两条线', members: [{ role: '查', task: '查日志', account: 'pool-a', model: 'GLM-5.2' }] };
  const r = await h.team.invoke('mid-0001', 'propose', plan);
  assert.equal(r.status, 'pending');
  assert.ok(h.msgs('top-0001').some(m => /m1（mid-0001）招了 1 人（计划待批准）：拆两条线。它现在是中层/.test(m.text) && m.passive));
  await assert.rejects(h.team.invoke('leaf-0001', 'propose', plan), /招人被拒：你在负责人树第 3 级，最多 3 级/);
  await assert.rejects(h.team.invoke('cc-0001', 'propose', plan), /只有 CodeAgent 会话能当负责人招人/);
});
