'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const driver = require('../core/coding-driver');
const { teamGuideFor, withDriverRules, GUIDE_VERSION } = require('../core/team-guide');
const { harness, PLAN } = require('./helpers/team-tree-harness');
const cli = require('../scripts/hub');
const coding = driver.enabled() ? test : test.skip;
const normal = { kind: 'codex', companyRoute: 'proxy', status: 'idle' };
const model = 'deepseek-v4.1-flash-1017';

coding('群聊按本轮分工发言，引用和队友消息不引发二次组队，保留具体角色规则', () => {
  const text = require('../core/group-chat-orchestrator').buildSystemPromptText('复核员', '', {
    kind: 'deepseek-acp', extraRules: '核对发送回执与重复的回合号', workspace: 'D:/work' });
  assert.match(text, /你是复核员/);
  assert.match(text, /引用会话/);
  assert.match(text, /不替其他成员发言或招募小队/);
  assert.match(text, /无需再发一次/);
  assert.match(text, /核对发送回执与重复的回合号/);
  assert.doesNotMatch(text, /hub peer run|hub team propose/);
});

coding('DSH 卡片共用历史目录时，用于团队命令的进程按会话隔离；无身份的池仍复用', t => {
  const hosts = require('../core/dsh-card-host');
  const scope = 'coding-test-' + process.pid;
  const pool = new Set();
  const get = commandSessionId => {
    const host = hosts.acquireDshCardHost(scope, { capacity: 4, commandSessionId });
    pool.add(host);
    return host;
  };
  t.after(() => Promise.all([...pool].map(host => host.stop())));
  const a = get('first'), b = get('second'), other = get('');
  assert.notEqual(a, b);
  assert.notEqual(a, other);
  assert.notEqual(a.tag, b.tag);
  assert.equal(a.scope, b.scope);
  assert.equal(get('first'), a);
  assert.equal(get(''), other);
});

for (const kind of ['codeagent', 'deepseek-acp', 'claude', 'codex', 'codex-resume', 'claude-resume']) {
  coding('组队、重复提交、审批、回报与黑板 · ' + kind, async t => {
    const h = harness(t);
    const s = h.add('boss-0001', { ...normal, kind });
    assert.match(teamGuideFor(s).text, /hub team propose --plan-file/);
    assert.match(teamGuideFor(s).text, /hub peer run/);
    const initial = await h.team.invoke(s.id, 'propose', PLAN);
    assert.ok(initial.planId);
    assert.equal(h.created(), 0);
    await h.team.decide({ leadSid: s.id, planId: initial.planId, approve: true });
    assert.equal(h.created(), 1);
    const kid = h.team.teamOfLead(s.id).members[0];
    assert.equal(kid.status, 'active');
    assert.ok(h.team.leadOptions().some(l => l.sid === s.id));
    const twice = await h.team.invoke(s.id, 'propose', PLAN);
    assert.equal(twice.status, 'duplicate');
    await h.team.invoke(kid.sid, 'send', { to: 'lead', message: '首次收到了完整草稿，没有重复提交。' });
    assert.ok(await h.hub.invoke(s.id, 'board', {}));
    assert.equal(h.created(), 1);
    if (kind !== 'codeagent') await assert.rejects(h.hub.invoke(s.id, 'sessions', {}), /无权|只对/);
  });
}

coding('受限、无来源、远程和群聊会话不能自行招募和独立复核', async t => {
  const h = harness(t);
  let i = 0;
  for (const patch of [{ meetingId: 'room' }, { permissionMode: 'plan' }, { visitorAccess: true },
    { codeagentRemote: true }, { purpose: 'teammate-visitor' }, { purpose: 'company-assistant' }, { kind: 'powershell' },
    { hiddenFromSidebar: true }, { autonomous: true }, { companyRoute: 'local' }, { companyRoute: '' },
    { companyUpstream: 'own' }, { memberAccess: 'read' }, { memberReadOnly: true }, { status: 'dormant' },
    { codexSandbox: 'read-only' }, { cliApiProfileId: 'custom' }, { kind: 'codeagent', meetingId: 'room' }]) {
    const s = h.add('blocked-' + (++i), { ...normal, ...patch });
    await assert.rejects(h.team.invoke(s.id, 'propose', PLAN));
    await assert.rejects(h.hub.invoke(s.id, 'peer', { sub: 'models' }));
    assert.equal(withDriverRules(s, null), null);
  }
  assert.equal(h.created(), 0);
});

coding('提示不依赖个人技能目录，DSH 和 Codex 合并原规则，普通 Claude Code 不重复注入', () => {
  const rules = { version: 'v1', content: '项目按现有测试命令运行', label: '规则', baseVersion: 'v0' };
  for (const kind of ['deepseek-acp', 'codex-resume']) {
    const s = { ...normal, kind, companyUpstream: 'gateway', companyGatewayId: 'default' };
    const combined = withDriverRules(s, rules);
    assert.equal(combined.baseVersion, 'v0');
    assert.equal(combined.version, 'v1+' + GUIDE_VERSION);
    assert.ok(combined.content.startsWith(rules.content));
    assert.match(withDriverRules(s, null).content, /hub driver/);
    assert.equal(withDriverRules({ ...s, hubTeamMember: true }, rules), rules);
  }
  assert.equal(withDriverRules({ ...normal, kind: 'claude' }, rules), rules);
  assert.equal(teamGuideFor({ ...normal, hubTeamMember: true }), null);
  assert.equal(teamGuideFor({ ...normal, purpose: 'writing' }), null);
  assert.match(driver.help, /--deliver/);
  for (const source of [driver.guide, driver.help]) {
    const stages = ['hub peer models','hub peer run --other','hub peer wait --id'].map(s=>source.indexOf(s));
    assert.ok(stages[0]>=0 && stages[0]<stages[1] && stages[1]<stages[2]);
    assert.ok(source.indexOf('hub peer list') < 0 || source.indexOf('hub peer list') > stages[2]);
  }
  assert.doesNotMatch(driver.guide, /[A-Z]:\\|TEAM_TOKEN|HOOK_AUTH/);
});

coding('提交或等待中断不建议重跑。始终只发一条命令', async t => {
  const h = harness(t);
  const file = path.join(h.dir, '复核 材料.md');
  fs.writeFileSync(file, '复核本轮圆桌关闭时序');
  const sent = [];
  const hooks = { env:{}, post: async req => { sent.push(req.args.sub); throw Error('超时，请用同一个 --key 重试'); } };
  await assert.rejects(cli.main(['peer','run','--other','--task-file',file,'--seconds','8'],hooks),
    e => /hub peer list/.test(e.message) && !/--key/.test(e.message));
  await assert.rejects(cli.main(['peer','wait','--id','123'],hooks),
    e => /原编号/.test(e.message) && !/--key/.test(e.message));
  assert.deepEqual(sent,['run','wait']);
});

coding('命令行支持中文路径、UTF-8 BOM、状态与取消；不同来源、命令和错别字不接受', t => {
  const h = harness(t);
  const file = path.join(h.dir, '复核 任务.md');
  const task = '独立核对\n关闭圆桌后重开，确认草稿没有重发。';
  fs.writeFileSync(file, '\ufeff' + task);
  assert.deepEqual(cli.buildRequest(['driver']), { driver: true });
  assert.deepEqual(cli.buildRequest(['peer', 'run', '--model', model, '--task-file', file]), {
    action: 'peer', args: { sub: 'run', model, task } });
  assert.deepEqual(cli.buildRequest(['peer','run','--other','--task-file',file]), {
    action:'peer', args:{ sub:'run', other:true, task } });
  assert.deepEqual(cli.buildRequest(['peer','run','--other','--task-file',file,'--seconds','8']), {
    action:'peer', args:{ sub:'run', other:true, task, seconds:8 }, timeoutMs:18000 });
  for (const value of ['0','x','-1','65','0.5']) {
    assert.throws(() => cli.buildRequest(['peer','run','--model',model,'--task-file',file,'--seconds',value]), /等待时间/);
  }
  assert.throws(() => cli.buildRequest(['peer','run','--other','--model',model,'--task-file',file]), /二选一/);
  assert.throws(() => cli.buildRequest(['peer','run','--other','--other','--task-file',file]));
  const plan = path.join(h.dir, '组队计划.json');
  fs.writeFileSync(plan, '{"goal":"待排查","members":[{"task":"查看重开"}]');
  assert.throws(() => cli.buildRequest(['team','propose','--plan-file',plan]), error =>
    /JSON.*未提交/.test(error.message) && !error.message.includes('待排查'));
  assert.equal(cli.buildRequest(['peer', 'wait', '--id', 'abc', '--seconds', '60']).timeoutMs, 70000);
  for (const arg of [['run', '--model', model], ['run', '--source', 'own'], ['wait', '--id', 'a', '--seconds', '61'],
    ['wait', '--id', 'a', '--id', 'b'], ['run', '--cmd', 'echo'], ['status'], ['cancel'], ['run', '--task', 'inline']]) {
    assert.throws(() => cli.buildRequest(['peer', ...arg]));
  }
});

coding('从已保存的来源恢复，只有公司的对话接口可引导组队或复核', t => {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'driver-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const gw = require('../core/api-gateway');
  const sources = require('../core/api-sources');
  const { restrictions } = require('../core/coding-team-sources');
  const { SessionManager } = require('../core/session-manager');
  for (const [patch, allow] of [
    [{ origin:'ascend-free' }, true], [{ protocol:'anthropic' }, false],
    [{ baseURL:'https://custom.example.invalid/v1' }, false], [{ enabled:false }, false],
  ]) {
    const sid = 'src_test';
    gw.writeRaw(gw.scope(root, sid), { baseURL:gw.DEFAULT_BASE_URL, protocol:'chat',
      models:[model], encryptedKey:'fixture', ...patch });
    const fields = restrictions(sources.get(root, sid));
    const info = { ...normal, kind:'claude', companyUpstream:'gateway', companyGatewayId:sid, ...fields };
    assert.equal(driver.wantsGuide(info), allow);
    assert.equal(driver.wantsGuide(SessionManager.teamGuideOpts(info)), allow);
    assert.doesNotMatch(JSON.stringify(fields), /https?:|fixture|src_test/);
  }
});
