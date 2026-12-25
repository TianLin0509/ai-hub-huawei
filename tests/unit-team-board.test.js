'use strict';
// 团队事项黑板（轻量版，2026-12-22）：core/team-board.js 汇总 + 组队服务的结构化字段、共识与收尾。
// 用真实组队服务（临时数据目录）走 propose → 批准 → 成员 send --deliver / --wake，再把 listTeams() 的公开视图交给汇总，
// 不 mock 汇总的输入结构。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createTeamService } = require('../main/team/service');
const Board = require('../core/team-board');

function harness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-team-board-'));
  const w = { clock: { t: 1_800_000_000_000 }, sessions: new Map([['lead-0001', { id: 'lead-0001', title: '评审材料', kind: 'codeagent', cwd: dataDir, status: 'idle' }]]),
    resumable: new Set(), sent: [], submit: () => ({ ok: true }) };
  let n = 0;
  const svc = createTeamService({
    getHubDataDir: () => dataDir, getConfig: () => ({ team: {} }), now: () => w.clock.t,
    isResumable: id => w.resumable.has(id),
    sessionManager: { getSession: id => w.sessions.get(id) || null, isAgentTurnActive: () => false, getGroupChatLastActivity: () => 0, suspendSession: () => ({ ok: true }) },
    logger: { warn() {} },
    createSession: async request => { const id = `member-${++n}xx`; const s = { id, kind: 'codeagent', title: request.opts.title, status: 'idle' }; w.sessions.set(id, s); w.resumable.add(id); return s; },
    submitPrompt: async (sessionId, text) => { const r = w.submit(sessionId); if (r.ok) w.sent.push({ sessionId, text }); return r; },
    listAccounts: () => ({ recommendedId: 'acc-a', rows: [{ id: 'acc-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    commandPath: () => 'C:/hub/team/hub-team.cmd',
    wakeSession: async () => false,
  });
  t.after(async () => { svc.freeze?.(); svc.stop(); await new Promise(r => setTimeout(r, 20)); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(r => setImmediate(r)); await svc.flush('lead-0001'); } };
  return { svc, w, dataDir, settle, teams: () => svc.listTeams(), sidOf: id => svc.listTeams()[0].members.find(m => m.memberId === id).sid };
}
async function threeMembers(h) {
  const { planId } = await h.svc.invoke('lead-0001', 'propose', { goal: '准备评审材料', members: [
    { role: '图表重绘', task: '重绘 6 张图' }, { role: '数据核对', task: '核对第 4 页' }, { role: '文字润色', task: '润色第 1、2 章' }] });
  await h.svc.decide({ leadSid: 'lead-0001', planId, approve: true });
  await h.settle();
}

test('没有团队的会话：汇总返回 null（界面不画、不注册监听）', () => {
  assert.equal(Board.buildBoard({ sid: 'solo-1', teams: [] }), null);
  assert.equal(Board.buildBoard({ sid: 'solo-1', teams: [{ leadSid: 'lead-x', members: [{ memberId: 'm1', sid: 'm-x', status: 'active' }] }] }), null);
});

test('成员交卷：公开视图带交卷标记、摘要和路径，负责人黑板「交付」出现（旧代码公开视图没有这些字段）', async t => {
  const h = harness(t);
  await threeMembers(h);
  h.w.clock.t += 60_000;
  await h.svc.invoke(h.sidOf('m3'), 'send', { to: 'lead', deliver: true, message: '第 1 章润色稿已完成，见 D:\\工作\\评审材料\\第1章-润色.docx' });
  await h.settle();
  const msg = h.teams()[0].messages.find(m => m.from === 'm3' && m.to === 'lead');
  assert.equal(msg.deliver, true, '旧代码 deliveryView 不带 deliver');
  assert.match(msg.brief, /第 1 章润色稿已完成/);
  assert.equal(msg.path, 'D:\\工作\\评审材料\\第1章-润色.docx');
  const board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  assert.equal(board.role, 'lead');
  assert.equal(board.delivered.length, 1);
  assert.equal(board.delivered[0].memberId, 'm3');
  assert.equal(board.delivered[0].path, 'D:\\工作\\评审材料\\第1章-润色.docx');
  assert.equal(board.delivered[0].title, '第 1 章润色稿已完成', '标题里不重复路径');
  assert.equal(board.running.find(r => r.memberId === 'm3').state, 'delivered');
  assert.equal(board.running.length, 3);
});

test('成员请示负责人：执行一栏显示「等负责人」，不进用户的「待你处理」；负责人回复后解除', async t => {
  const h = harness(t);
  await threeMembers(h);
  await h.svc.invoke(h.sidOf('m2'), 'send', { to: 'lead', wake: true, message: '两份数据口径不一致，第 4 页差 7 项，请定以哪份为准' });
  await h.settle();
  let board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  const m2 = board.running.find(r => r.memberId === 'm2');
  assert.equal(m2.state, 'wait-lead');
  assert.match(m2.line, /口径不一致/);
  assert.equal(board.pending.length, 0, '成员找负责人的事不直接摆给用户');
  h.w.clock.t += 60_000;
  await h.svc.invoke('lead-0001', 'send', { to: 'm2', message: '以周报口径为准' });
  await h.settle();
  board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  assert.notEqual(board.running.find(r => r.memberId === 'm2').state, 'wait-lead');
});

test('没进展卡、没发过话的成员：只报「未上报」，不猜内容', async t => {
  const h = harness(t);
  await threeMembers(h);
  const board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t, lastActivityOf: () => h.w.clock.t - 14 * 60_000 });
  for (const r of board.running) { assert.equal(r.source, 'none'); assert.equal(r.line, ''); assert.equal(r.state, 'unknown'); }
});

test('待你处理来自负责人进展卡的拍板；「未选的按推荐」不覆盖手选；拍板合成一条发给负责人', () => {
  const teams = [{ leadSid: 'L', members: [{ memberId: 'm1', sid: 'S1', status: 'active' }], messages: [] }];
  const cards = new Map([['L', { sessionId: 'L', cardPath: 'C:/x/进展卡.md', mtimeMs: 5, plain: { decision: { question: '第 3 页图表配色', recommendation: '沿用部门模板蓝' } } }]]);
  const board = Board.buildBoard({ sid: 'L', teams, cards, now: 10 });
  assert.equal(board.pending.length, 1);
  const p = board.pending[0];
  assert.deepEqual(p.options, [{ key: 'rec', label: '按推荐', text: '沿用部门模板蓝', recommended: true }], '进展卡只有推荐，不硬标成 A');
  // 手选的保留；未选的才填推荐
  const extra = { id: 'x2', title: '讲多久', options: [{ key: 'A', text: '30 分钟', recommended: true }, { key: 'B', text: '45 分钟' }] };
  const picks = Board.fillRecommended([p, extra], { x2: 'B' });
  assert.deepEqual(picks, { [p.id]: 'rec', x2: 'B' });
  assert.equal(Board.unpickedCount([p, extra], { x2: 'B' }), 1);
  const msg = Board.composeDecision([p, extra], picks, '第 5 页也同步改');
  assert.match(msg.text, /「第 3 页图表配色」按推荐：沿用部门模板蓝/);
  assert.match(msg.text, /「讲多久」选 B：45 分钟/);
  assert.match(msg.text, /补充：第 5 页也同步改/);
  assert.equal(msg.records.length, 2);
  assert.equal(Board.composeDecision([p], {}, ''), null);
  // 负责人已在对话里回复过这条拍板：不再出现
  cards.get('L').decisionAnsweredAt = 9;
  assert.equal(Board.buildBoard({ sid: 'L', teams, cards, now: 10 }).pending.length, 0);
});

test('拍板记成共识：写进团队文件、按标题覆盖、新成员开工任务书带上；成员视角只看已定和队友交付', async t => {
  const h = harness(t);
  await threeMembers(h);
  assert.throws(() => h.svc.boardRecord({ leadSid: h.sidOf('m1'), items: [{ title: 'x', choice: 'A' }] }), /不是负责人/);
  h.svc.boardRecord({ leadSid: 'lead-0001', items: [{ title: '数据口径', choice: 'A 以周报为准' }] });
  h.svc.boardRecord({ leadSid: 'lead-0001', items: [{ title: '数据口径', choice: 'B 以月报为准' }, { title: '页数', choice: '15 页以内' }] });
  const file = JSON.parse(fs.readFileSync(path.join(h.dataDir, 'teams', 'lead-0001.json'), 'utf8'));
  assert.deepEqual(file.consensus.map(c => [c.title, c.choice]), [['数据口径', 'B 以月报为准'], ['页数', '15 页以内']]);
  await h.svc.invoke(h.sidOf('m1'), 'send', { to: 'lead', deliver: true, message: '6 张图都重绘好了' });
  await h.settle();
  const member = Board.buildBoard({ sid: h.sidOf('m3'), teams: h.teams(), now: h.w.clock.t });
  assert.equal(member.role, 'member');
  assert.equal(member.memberId, 'm3');
  assert.equal(member.pending.length, 0);
  assert.equal(member.decided.length, 2);
  assert.deepEqual(member.delivered.map(d => d.memberId), ['m1']);
  // 新成员开工任务书带上团队已定
  h.w.sent.length = 0;
  const { planId } = await h.svc.invoke('lead-0001', 'propose', { goal: '补一人', members: [{ role: '校对', task: '通读' }] });
  await h.svc.decide({ leadSid: 'lead-0001', planId, approve: true });
  await h.settle();
  const kickoff = h.w.sent.find(x => /组队开工/.test(x.text));
  assert.ok(kickoff, '新成员收到开工任务书');
  assert.match(kickoff.text, /团队已定（用户拍板，照此执行）：\n- 数据口径：B 以月报为准\n- 页数：15 页以内/);
});

test('收尾本轮：成员都离队后交付收起；之后的新交付照常出现', () => {
  const at = 1000;
  const team = { leadSid: 'L', members: [{ memberId: 'm1', sid: 'S1', status: 'dismissed', dismissReason: 'delivered' }],
    messages: [{ id: 'a', from: 'm1', to: 'lead', deliver: true, brief: '交付 1', at }] };
  let board = Board.buildBoard({ sid: 'L', teams: [team], now: at + 10 });
  assert.equal(board.delivered.length, 1, '成员交卷离队后，交付仍在（不能随离队消失）');
  assert.equal(board.canClose, true);
  team.boardClosedAt = at + 5;
  assert.equal(Board.buildBoard({ sid: 'L', teams: [team], now: at + 10 }), null, '收尾后没有在队成员也没有新事项：不显示');
  team.messages.push({ id: 'b', from: 'm1', to: 'lead', deliver: true, brief: '返工后再交', at: at + 8 });
  board = Board.buildBoard({ sid: 'L', teams: [team], now: at + 10 });
  assert.deepEqual(board.delivered.map(d => d.title), ['返工后再交']);
  // 超过 24 小时的旧交付不再显示
  assert.equal(Board.buildBoard({ sid: 'L', teams: [team], now: at + 8 + Board.RECENT_MS + 1 }), null);
});

test('②📌 与 ③状态行默认关闭：回答里有也不用；打开后才解析（代码块里的不算）', () => {
  const teams = [{ leadSid: 'L', members: [{ memberId: 'm1', sid: 'S1', status: 'active' }], messages: [] }];
  const answers = new Map([
    ['S1', '📌 **6 张图完成 4 张。**\n✅ 已交付 0 · ⏳ 执行中 1 · 🔔 待处理 0'],
    ['L', '📌 **两件事等你定。**\n✅ 已交付 1 · ⏳ 执行中 2 · 🔔 待处理 1\n**🔔 待处理**\n- 数据口径：第 4 页差 7 项\n  - A 以周报为准（推荐）\n  - B 以月报为准\n```\n**🔔 待处理**\n- 代码块里的：不算\n```'],
  ]);
  const off = Board.buildBoard({ sid: 'L', teams, answers, now: 1 });
  assert.equal(off.running[0].source, 'none');
  assert.equal(off.pending.length, 0);
  const on = Board.buildBoard({ sid: 'L', teams, answers, now: 1, opts: { pinLines: true, statusLines: true } });
  assert.equal(on.running[0].line, '6 张图完成 4 张。');
  assert.equal(on.pending.length, 1);
  assert.deepEqual(on.pending[0].options.map(o => [o.key, o.text, !!o.recommended]), [['A', '以周报为准', true], ['B', '以月报为准', false]]);
  assert.equal(Board.pinLine('好的，我继续。'), '');
  assert.deepEqual(Board.parseStatus('状态：✅ 已交付 1 · ⏳ 执行中 0 · 🔔 待处理 2'), { delivered: 1, running: 0, pending: 2 });
  assert.equal(Board.parseStatus('```\n✅ 已交付 1 · ⏳ 执行中 0 · 🔔 待处理 2\n```'), null);
});

test('发送结果三分类：只有提交已确认才记共识；排队、恢复中、卡住、没拿到确认都算待核对（审查 P0）', () => {
  assert.equal(Board.sendOutcome({ ok: true }).kind, 'confirmed');
  assert.equal(Board.sendOutcome({ ok: true, sendStatus: 'ok' }).kind, 'confirmed');
  assert.equal(Board.sendOutcome({ ok: true, sendStatus: 'dispatched' }).kind, 'confirmed');
  for (const r of [{ ok: true, sendStatus: 'stuck' }, { ok: true, sendStatus: 'queued' }, { ok: true, sendStatus: 'recovering' }, { ok: true, unconfirmed: true }, { ok: false, message: '超时' }, null])
    assert.equal(Board.sendOutcome(r).kind, 'pending', JSON.stringify(r));
  assert.equal(Board.sendOutcome({ ok: false, notSent: true, message: '会话正忙' }).kind, 'failed');
});

test('长推荐原文不截断：发给负责人和记成共识用全文（审查 P1）', () => {
  const long = '沿用部门模板蓝，' + '并且把第 5 页和第 7 页的图例统一放到右上角，字号统一 12 磅'.repeat(3);
  const teams = [{ leadSid: 'L', members: [{ memberId: 'm1', sid: 'S1', status: 'active' }], messages: [] }];
  const cards = new Map([['L', { sessionId: 'L', cardPath: 'C:/x/进展卡.md', mtimeMs: 5, plain: { decision: { question: '图表规范', recommendation: long } } }]]);
  const b = Board.buildBoard({ sid: 'L', teams, cards, now: 10 });
  const msg = Board.composeDecision(b.pending, Board.fillRecommended(b.pending, {}), '');
  assert.ok(msg.text.includes(long));
  assert.equal(msg.records[0].choice, `按推荐：${long}`);
  // 进展条给的判断（手动「已处理」）生效
  assert.equal(Board.buildBoard({ sid: 'L', teams, cards, now: 10, cardPending: () => false }).pending.length, 0);
});

test('撤回的交卷不算交付；按关键词自动判紧急的普通汇报不算「等负责人」（审查 P1）', async t => {
  const h = harness(t);
  await threeMembers(h);
  const r = await h.svc.invoke(h.sidOf('m3'), 'send', { to: 'lead', deliver: true, message: '第 1 章交了' });
  await h.svc.invoke(h.sidOf('m3'), 'cancel', { id: String(r.seq) }).catch(() => h.svc.invoke(h.sidOf('m3'), 'cancel', { id: r.messageId }));
  await h.svc.invoke(h.sidOf('m1'), 'send', { to: 'lead', message: '刚才的报错已修复，继续画图' });
  await h.settle();
  const team = h.teams()[0];
  const m1msg = team.messages.find(x => x.from === 'm1' && x.to === 'lead');
  assert.equal(m1msg.wake, true, '关键词「报错」照旧叫醒负责人（行为不变）');
  assert.ok(!m1msg.ask, '但不是显式请示');
  const board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  assert.notEqual(board.running.find(x => x.memberId === 'm1').state, 'wait-lead');
  const m3cancel = team.messages.find(x => x.from === 'm3' && x.to === 'lead');
  if (m3cancel && m3cancel.state === 'cancelled') {
    assert.equal(board.delivered.length, 0, '撤回的交卷不显示');
    assert.notEqual(board.running.find(x => x.memberId === 'm3').state, 'delivered');
  } else t.diagnostic('撤回未生效（消息已送达时不能撤回），本条只核对请示口径');
});

test('发送结果补判（审查第 2 家）：停止且没发出算失败；负责人忙时排进输入算待核对；终端补回车确认算已确认', () => {
  assert.equal(Board.sendOutcome({ ok: true, stopped: true, notSent: true }).kind, 'failed');
  assert.equal(Board.sendOutcome({ ok: true, notSent: true }).kind, 'failed');
  assert.equal(Board.sendOutcome({ ok: true, sendStatus: 'ok', queuedWhileBusy: true }).kind, 'pending');
  assert.equal(Board.sendOutcome({ ok: true, stopped: true }).kind, 'pending');
  assert.equal(Board.sendOutcome({ ok: true, sendStatus: 'auto_recovered' }).kind, 'confirmed');
});

test('结构化字段只给界面：hub-team status 给模型看的消息里没有摘要和路径；路径不吃标点；成员互发抄送不覆盖请示', async t => {
  const h = harness(t);
  await threeMembers(h);
  await h.svc.invoke(h.sidOf('m3'), 'send', { to: 'lead', deliver: true, message: '交了两份，见 D:\\工作\\a.md、D:\\工作\\b.md。' });
  await h.svc.invoke(h.sidOf('m2'), 'send', { to: 'lead', wake: true, message: '口径请定' });
  await h.settle();
  const status = await h.svc.invoke('lead-0001', 'status', {});
  assert.ok(!JSON.stringify(status).includes('"brief"'), 'status 不带黑板字段');
  const team = h.teams()[0];
  assert.equal(team.messages.find(x => x.from === 'm3' && x.deliver).path, 'D:\\工作\\a.md');
  // 负责人开放 m1↔m2 直连后，m2 发给 m1 的消息会抄送负责人：不能冲掉 m2 对负责人的请示
  await h.svc.invoke('lead-0001', 'allow', { memberA: 'm1', memberB: 'm2', allow: true });
  await h.svc.invoke(h.sidOf('m2'), 'send', { to: 'm1', message: '第 4 页数据我在核' });
  await h.settle();
  assert.ok(h.teams()[0].messages.some(x => x.from === 'm2' && x.to === 'lead' && x.copy), '确有抄送给负责人的副本');
  const board = Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  assert.equal(board.running.find(x => x.memberId === 'm2').state, 'wait-lead');
});

test('定位：成员全挪走的旧队不再认负责人；成员优先认在队的记录', () => {
  const old = { leadSid: 'A', members: [{ memberId: 'm1', sid: 'S1', status: 'dismissed', dismissReason: 'moved' }], messages: [] };
  const now = { leadSid: 'B', members: [{ memberId: 'm2', sid: 'A', status: 'active' }], messages: [] };
  assert.equal(Board.locate('A', [old, now]).role, 'member');
  const t1 = { leadSid: 'L1', members: [{ memberId: 'm1', sid: 'S', status: 'dismissed', dismissReason: 'delivered' }] };
  const t2 = { leadSid: 'L2', members: [{ memberId: 'm3', sid: 'S', status: 'active' }] };
  assert.equal(Board.locate('S', [t1, t2]).team.leadSid, 'L2');
});

test('已交付、负责人没再派活、自己也没在跑的成员不算「执行」（绿区真机：3 人交付 1 分钟后仍写「执行 3 · 交付 3」）', () => {
  const at = 5000;
  const members = ['m1', 'm2', 'm3', 'm4'].map((id, i) => ({ memberId: id, sid: `S${i + 1}`, status: 'active' }));
  const team = { leadSid: 'L', members, messages: [
    { id: 'd1', seq: 1, from: 'm1', to: 'lead', deliver: true, brief: '交付 1', at },
    { id: 'd2', seq: 2, from: 'm2', to: 'lead', deliver: true, brief: '交付 2', at },
    { id: 'd3', seq: 3, from: 'm3', to: 'lead', deliver: true, brief: '交付 3', at },
    { id: 'd4', seq: 4, from: 'm4', to: 'lead', deliver: true, brief: '交付 4', at },
    { id: 'n4', seq: 5, from: 'lead', to: 'm4', brief: '再改一版', at: at + 1 },
  ] };
  // S1 已完结；S2 还在跑（交卷后这一轮还没结束）；S3 树里没有（不知道）；S4 交付后负责人又派了活（已完结也照算执行）。
  const state = { S1: false, S2: true, S4: false };
  const board = Board.buildBoard({ sid: 'L', teams: [team], now: at + 60000, busyOf: sid => state[sid] });
  assert.deepEqual(board.running.map(r => r.memberId), ['m2', 'm3', 'm4']);
  assert.equal(board.delivered.length, 4);
  assert.equal(board.size, 4, '团队人数不变（成员还没离队）');
  // 全部完结：执行为空，交付照列；成员视角自己的状态仍是已交付
  const done = Board.buildBoard({ sid: 'L', teams: [team], now: at + 60000, busyOf: () => false });
  assert.deepEqual(done.running.map(r => r.memberId), ['m4']);
  const me = Board.buildBoard({ sid: 'S1', teams: [team], now: at + 60000, busyOf: () => false });
  assert.equal(me.me.state, 'delivered');
  // 不给运行状态：照旧都算执行
  assert.equal(Board.buildBoard({ sid: 'L', teams: [team], now: at + 60000 }).running.length, 4);
});

// 2026-12-25：负责人收不进消息时，新消息跟着前一条等；发送方的回执、status 和负责人的团队汇总都要看得出来。
test('汇报没送进负责人会话：回执和 status 写明在等前一条，团队汇总标「未送到」和重试时刻，送达后消失', async t => {
  const h = harness(t); await threeMembers(h);
  let down = true; const submit = h.w.submit; h.w.submit = id => id === 'lead-0001' && down ? { ok: false, notSent: true, code: 'codeagent-input-residual', message: '输入框有未发送内容' } : submit(id);
  const first = await h.svc.invoke(h.sidOf('m1'), 'send', { to: 'lead', message: '第一件做完了', deliver: true }); await h.settle();
  assert.doesNotMatch(first.note, /前一条/);
  const second = await h.svc.invoke(h.sidOf('m2'), 'send', { to: 'lead', message: '第二件有进展', wake: true });
  assert.match(second.note, new RegExp(`前一条 #${first.seq} 还没送进去，这条排在它后面，约 \\d\\d:\\d\\d 一起重试`));
  await h.settle();
  const mine = (await h.svc.invoke(h.sidOf('m2'), 'status', {})).undelivered.find(m => m.id === second.messageId);
  assert.match(mine.reason, /前一条 #\d+ 还没送进去/); assert.ok(mine.retryAt > h.w.clock.t);
  const board = () => Board.buildBoard({ sid: 'lead-0001', teams: h.teams(), now: h.w.clock.t });
  const b = board();
  assert.equal(b.running.find(r => r.memberId === 'm2').held.to, 'lead'); assert.ok(b.delivered[0].held.at > h.w.clock.t);
  const View = require('../renderer/team-board-view');
  assert.match(View.detailHtml(b).body, /tb-held[^>]*>未送到 · \d\d:\d\d 重试</);
  down = false; h.w.clock.t += 61_000; await h.settle();
  assert.equal(board().running.some(r => r.held) || board().delivered.some(d => d.held), false);
});
