'use strict';
// node --test tests/unit-company-agent-board.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTeamService } = require('../main/team/service');
const { handleTeamRequest } = require('../main/team/route');
const { createHubCliService } = require('../core/hub-cli/service');
const { syncCompanyTeamSkill, BUNDLE_FILE } = require('../core/codeagent-bundled-skills');
const cli = require('../scripts/hub');
const coding = require('../core/coding-driver').enabled();
const inCoding = coding ? test : test.skip;

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'company-agent-board-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 只替代会话进程和投递回执。组队、角色与身份、黑板和命令都用产品代码。
function harness(t) {
  const dataDir = temp(t);
  let clock = 1800000000000;
  const now = () => clock;
  const sessions = new Map(['lead-1', 'work-1', 'work-2', 'lead-2', 'work-3', 'solo-1'].map(id =>
    [id, { id, kind: 'codeagent', title: id, status: 'idle', cwd: dataDir }]));
  const getSession = id => sessions.get(id);
  const team = createTeamService({ getHubDataDir: () => dataDir, now,
    sessionManager: { getSession, isAgentTurnActive: () => false, getGroupChatLastActivity: () => 0 },
    submitPrompt: async () => ({ ok: true }),
  });
  t.after(() => { team.freeze(); team.stop(); });
  team.attachMember({ leadSid: 'lead-1', sessionId: 'work-1' });
  team.attachMember({ leadSid: 'lead-1', sessionId: 'work-2' });
  team.attachMember({ leadSid: 'lead-2', sessionId: 'work-3' });
  team.boardRecord({ leadSid: 'lead-1', items: [{ title: '数据来源', choice: '沿用团队 CSV' }, { title: '外观', choice: '蓝色' }] });
  team.boardRecord({ leadSid: 'lead-2', items: [{ title: '其他团队私有', choice: '其他团队内容' }] });
  const cards = [
    { sessionId: 'lead-1', cardPath: 'D:/private/card.md', mtimeMs: now(), plain: { decision: { question: '报告格式', recommendation: 'PDF' } } },
    { sessionId: 'work-1', plain: { line: '统计表核对中' } },
    { sessionId: 'work-2', plain: { line: '待复核的草案' } },
    { sessionId: 'work-3', plain: { line: '其他团队进展' } },
  ];
  const deps = {
    getSession, team: () => team, teamOfMember: team.teamOfMember, teamOfLead: team.teamOfLead,
    getCards: () => cards, readFinals: () => assert.fail('不读取会话正文'),
    getAllSessions: () => assert.fail('不遍历会话'),
  };
  const service = createHubCliService({ dataDir, deps, now, tickMs: 0 });
  const invoke = (sid, args) => service.invoke(sid, 'board', args);
  const flush = async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise(resolve => setImmediate(resolve));
      await team.flush('lead-1');
      await team.flush('lead-2');
    }
  };
  return { service, invoke, sessions, team, deps, cards, flush, advance: n => { clock += n; } };
}

inCoding('负责人读取本队进展卡、交付、请示和共识，成员只看本人进展、队友交付和共识', async t => {
  const h = harness(t);
  await h.flush();
  h.advance(1000);
  await h.team.invoke('work-2', 'send', { to: 'lead', deliver: true, message: '汇总表已交付，见 D:\\private\\table.docx\n此处为私有正文' });
  await h.flush();
  const lead = await h.invoke('lead-1');
  assert.equal(lead.role, 'lead');
  assert.equal(lead.pending[0].title, '报告格式');
  assert.equal(lead.pending[0].recommendation, 'PDF');
  assert.equal(lead.running[0].line, '统计表核对中');
  assert.match(lead.delivered[0].title, /汇总表已交付/);
  assert.equal(lead.decided.length, 2);
  assert.doesNotMatch(JSON.stringify(lead), /private|\.docx|其他团队|私有正文|work-1|lead-1/);
  const member = await h.invoke('work-1');
  assert.equal(member.role, 'member');
  assert.equal(member.pending.length, 0);
  assert.deepEqual(member.running.map(r => r.memberId), ['m1']);
  assert.equal(member.delivered.length, 1);
  assert.doesNotMatch(JSON.stringify(member), /报告格式|草案|其他团队|私有正文/);
  assert.deepEqual((await h.invoke('work-2')).delivered, []);
  await h.team.invoke('work-1', 'send', { to: 'lead', wake: true, message: '请复核第八行' });
  await h.flush();
  assert.equal((await h.invoke('lead-1')).running[0].state, 'wait-lead');
  assert.doesNotMatch(JSON.stringify(await h.invoke('work-2')), /请复核第八行/);
  h.team.boardRecord({ leadSid: 'lead-1', items: [{ title: '报告格式', choice: '按推荐' }] });
  assert.deepEqual((await h.invoke('lead-1')).pending, []);
  h.cards[0].mtimeMs += 2000;
  assert.equal((await h.invoke('lead-1')).pending.length, 1);
  h.team.boardClose({ leadSid: 'lead-1' });
  h.cards[0].decisionAnsweredAt = 1;
  const closed = await h.invoke('lead-1');
  assert.deepEqual(closed.delivered, []);
  assert.deepEqual(closed.pending, []);
  assert.equal(closed.decided.length, 3);
});

inCoding('中层优先查看本队，卡片、请示、交付均先脱敏，超过 24 小时交付不展示', async t => {
  const h = harness(t);
  h.team.attachMember({ leadSid: 'work-1', sessionId: 'solo-1' });
  h.team.boardRecord({ leadSid: 'work-1', items: [{ title: '分组', choice: '本组决定' }] });
  const middle = await h.invoke('work-1');
  assert.equal(middle.role, 'lead');
  assert.deepEqual(middle.decided.map(d => d.choice), ['本组决定']);
  h.cards[0].plain.decision = { question: '联系方式', recommendation: '用 user@example.test' };
  h.cards[1].plain.line = '临时口令是 sample-only';
  await h.flush();
  await h.team.invoke('work-2', 'send', { to: 'lead', deliver: true, message: '验证码为 fixture-only' });
  await h.flush();
  const lead = await h.invoke('lead-1');
  assert.equal(lead.delivered.length, 1);
  assert.doesNotMatch(JSON.stringify(lead), /sample-only|fixture-only|example\.test|本组决定/);
  h.advance(24 * 3600 * 1000 + 1);
  assert.deepEqual((await h.invoke('lead-1')).delivered, []);
});

inCoding('会话鉴权拒绝冒用、跨队指定、离队、访客、后台、远程及未组队会话', async t => {
  const h = harness(t);
  await h.flush();
  const denied = await handleTeamRequest({ parsed: { action: 'board', sessionId: 'lead-1' },
    hookToken: 'fixture', teamTokenFor: () => null, service: h.service });
  assert.equal(denied.statusCode, 403);
  const allowed = await handleTeamRequest({ parsed: { action: 'board', sessionId: 'lead-2', serveClaim: true },
    serveClaim: async () => ({ sid: 'work-1' }), service: h.service });
  assert.equal(allowed.statusCode, 200);
  assert.equal(allowed.body.result.role, 'member');
  assert.doesNotMatch(JSON.stringify(allowed), /其他团队/);
  for (const args of [{ id: 'lead-2' }, { all: true }, { leadSid: 'lead-2' }, { notes: {} }])
    await assert.rejects(h.invoke('work-1', args), /黑板只支持/);
  await assert.rejects(h.invoke('solo-1'), /没有可读/);
  const normal = h.sessions.get('work-1');
  for (const extra of [{ visitorAccess: true }, { purpose: 'teammate-visitor' }, { autonomous: true },
    { status: 'dormant' }, { codeagentRemote: true }, { meetingId: 'forum' }]) {
    h.sessions.set('work-1', { ...normal, ...extra });
    await assert.rejects(h.invoke('work-1'), /不能使用|普通团队/);
  }
  h.sessions.set('work-1', normal);
  h.team.detachSession({ sid: 'work-1' });
  await assert.rejects(h.invoke('work-1'), /没有可读/);
});

inCoding('共识筛选不读取进展卡和团队消息，脱敏后再检索，避免命中隐私', async t => {
  const h = harness(t);
  await h.flush();
  h.team.boardRecord({ leadSid: 'lead-1', items: [{ title: '凭证', choice: 'token=private-marker' }] });
  h.deps.getCards = () => assert.fail('查共识不读卡');
  const raw = h.team.teamOfLead('lead-1');
  const messages = raw.messages;
  Object.defineProperty(raw, 'messages', { configurable: true, get() { assert.fail('查共识不读消息'); } });
  try {
    const result = await h.invoke('work-1', { notes: 'csv' });
    assert.deepEqual(Object.keys(result).sort(), ['decided', 'role']);
    assert.deepEqual(result.decided.map(x => x.title), ['数据来源']);
    assert.equal((await h.invoke('work-1', { notes: '外观' })).decided.length, 1);
    assert.equal((await h.invoke('work-1', { notes: 'private-marker' })).decided.length, 0);
    const all = await h.invoke('work-1', { notes: true });
    assert.equal(all.decided.length, 3);
    assert.doesNotMatch(JSON.stringify(all), /private-marker|其他团队/);
  } finally {
    Object.defineProperty(raw, 'messages', { configurable: true, writable: true, value: messages });
  }
});

inCoding('真实命令入口依照现有 /api/hub 协议发起只读查询，默认中文，可输出 JSON', async t => {
  const h = harness(t);
  await h.flush();
  const run = async argv => {
    let output = '';
    await cli.main(argv, { env: { CLAUDE_HUB_SESSION_ID: 'lead-1', CLAUDE_HUB_PORT: '1' }, out: s => { output += s; },
      post: async (req, _env, options) => {
        assert.equal(options.path, '/api/hub');
        return h.service.invoke('lead-1', req.action, req.args);
      } });
    return output;
  };
  assert.match(cli.HELP, /hub board/);
  assert.match(await run(['board']), /待处理[\s\S]*执行[\s\S]*共识/);
  assert.match(await run(['board', '--notes', 'csv']), /数据来源/);
  assert.deepEqual(JSON.parse(await run(['board', '--notes', '--json'])).decided.map(d => d.title), ['外观', '数据来源']);
  for (const bad of [['--id', 'lead-2'], ['--all'], ['--notes', 'a', 'b'], ['--to', 'lead']])
    assert.throws(() => cli.buildRequest(['board', ...bad]), /只能查当前团队/);
});

test('内置 company-team 增补黑板说明，个人修改保留', t => {
  const dir = temp(t);
  const file = path.join(dir, 'skills', 'company-team', 'SKILL.md');
  const sync = () => syncCompanyTeamSkill(dir, { distribution: { target: 'company', featureEnabled: () => true }, logger: null });
  assert.equal(sync().status, 'installed');
  assert.deepEqual(fs.readFileSync(file), fs.readFileSync(BUNDLE_FILE));
  assert.match(fs.readFileSync(file, 'utf8'), /hub board --notes/);
  assert.equal(sync().status, 'current');
  fs.appendFileSync(file, '\n用户补充的规则');
  assert.equal(sync().status, 'preserved');
  assert.match(fs.readFileSync(file, 'utf8'), /用户补充的规则/);
});

test('旧版隐藏命令且服务端拒绝直接调用', async t => {
  const distribution = require.cache[require.resolve('../core/distribution')];
  const was = distribution.exports, file = require.resolve('../scripts/hub'), prev = require.cache[file];
  try {
    distribution.exports = { ...was, target: 'public' };
    delete require.cache[file];
    const oldCli = require(file);
    assert.doesNotMatch(oldCli.HELP, /hub board/);
    assert.throws(() => oldCli.buildRequest(['board']), /不认识/);
    const service = createHubCliService({ dataDir: temp(t), tickMs: 0 });
    await assert.rejects(service.invoke('lead-1', 'board'), /未知动作/);
  } finally {
    distribution.exports = was;
    require.cache[file] = prev;
  }
});
