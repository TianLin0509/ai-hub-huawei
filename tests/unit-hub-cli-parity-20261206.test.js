'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHubCliService, projectRootOf } = require('../core/hub-cli/service');
const Kinds = require('../core/hub-cli/kinds');
const { createTeamService } = require('../main/team/service');
const hubCli = require('../scripts/hub.js');

const BACKENDS = [
  { kind: 'claude', label: 'Claude Code', ready: true, route: 'proxy', routeLabel: '公司模型（CodeAgent 账号，经本机反代）', companyRoute: true, models: ['GLM-5.2-WX', 'deepseek-v4.1-flash'], defaultModel: 'GLM-5.2-WX' },
  { kind: 'codex', label: 'Codex', ready: true, route: 'proxy', routeLabel: '公司模型（CodeAgent 账号，经本机反代）', companyRoute: true, models: ['GLM-5.2-WX'], defaultModel: 'GLM-5.2-WX' },
  { kind: 'deepseek-acp', label: 'DSH', ready: false, route: 'api', routeLabel: '自有接口', models: [], unavailableReason: '没配接口' },
];

function harness(t, { backends = BACKENDS, extraDeps = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cli-parity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const live = new Map(), busy = new Set(), sent = [], created = [], adopted = [], teamCalls = [], closed = [];
  const add = (id, extra = {}) => { const s = { id, kind: 'codeagent', title: id, cwd: dir, status: 'idle', ...extra }; live.set(id, s); return s; };
  add('lead-0001', { title: '负责人' });
  add('other-0002', { title: '别的会话' });
  let clock = Date.parse('2026-12-06T12:00:00Z');
  const teams = new Map(); // leadSid → { leadSid, members: [{ memberId, sid, status, manual, via }] }
  const teamOfLead = id => teams.get(id) || null;
  const teamOfMember = id => { for (const team of teams.values()) { const member = team.members.find(m => m.sid === id && m.status !== 'dismissed'); if (member) return { team, member }; } return null; };
  const deps = {
    getSession: id => live.get(id) || null,
    getSessionMetadata: id => live.get(id) || null,
    getAllSessions: () => [...live.values()],
    listKnownSessions: () => [],
    isAgentTurnActive: id => busy.has(id),
    createSession: async (kind, opts) => { created.push({ kind, opts }); const s = add(`new-${created.length}-xxxx`, { kind, title: opts.title, cwd: opts.cwd }); return { ...s, currentModel: { id: opts.model || 'GLM-5.2-WX' } }; },
    sendPrompt: async (id, text) => { sent.push({ id, text }); return { ok: true }; },
    readFinals: () => [], lastFinal: () => null,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2-WX'], defaultModel: 'GLM-5.2-WX' }] }),
    listBackends: () => backends,
    teamOfLead, teamOfMember,
    adoptHubChild: args => {
      adopted.push(args);
      let team = teamOfLead(args.parentSid) || teamOfMember(args.parentSid)?.team;
      if (!team) { team = { leadSid: args.parentSid, members: [], messages: [] }; teams.set(args.parentSid, team); }
      const member = { memberId: 'm' + (team.members.length + 1), sid: args.sessionId, status: 'active', manual: true, via: 'hub', ...(args.access ? { access: args.access } : {}) };
      team.members.push(member);
      return { ok: true, leadSid: team.leadSid, memberId: member.memberId };
    },
    teamInvoke: async (sid, action, args) => {
      teamCalls.push({ sid, action, args });
      if (action === 'dismiss') { const m = teamOfLead(sid).members.find(x => x.memberId === args.memberId); m.status = 'dismissed'; return { ok: true }; }
      return { messageId: 'msg-1', status: 'queued', note: '已排队，对方空闲时送达。' };
    },
    closeSession: async (id, opts) => { closed.push({ id, opts }); live.get(id).status = 'dormant'; return { ok: true, recoverable: true }; },
    supportsRecoverable: () => true,
    gitDirty: () => null,
    ...extraDeps,
  };
  const svc = createHubCliService({ dataDir: dir, deps, now: () => clock, tickMs: 0, logger: { warn() {} } });
  return { svc, dir, live, busy, sent, created, adopted, teamCalls, closed, teams, add, advance: ms => { clock += ms; } };
}

test('--kind 与组队成员同一集合：不在集合、没就绪、模型不在线路清单里当场拒绝', () => {
  assert.throws(() => Kinds.validateNew({ kind: 'gemini', backends: BACKENDS }), /没有后端「gemini」.*codeagent（CodeAgent） \/ claude（Claude Code） \/ codex（Codex） \/ deepseek-acp（DSH）/);
  assert.throws(() => Kinds.validateNew({ kind: 'deepseek-acp', backends: BACKENDS }), /DSH 在这台电脑上还不能用：没配接口/);
  assert.throws(() => Kinds.validateNew({ kind: 'claude', model: 'opus', backends: BACKENDS }), /没有模型「opus」；可选：GLM-5.2-WX、deepseek-v4.1-flash/);
  assert.equal(Kinds.validateNew({ kind: 'dsh', backends: [{ ...BACKENDS[2], ready: true }] }).kind, 'deepseek-acp', 'dsh 是 deepseek-acp 的别名');
  assert.equal(Kinds.validateNew({ backends: [] }).kind, 'codeagent', '不写 --kind 是 CodeAgent');
  assert.throws(() => Kinds.validateNew({ kind: 'claude', backends: [] }), /没有后端「claude」/, '公司策略没放行（backends 里没有）就不收');
});

test('--effort 只在推理档生效的线路上接受（与输入框推理档选择框同一口径）', () => {
  assert.equal(Kinds.validateNew({ kind: 'codeagent', effort: 'max', backends: BACKENDS }).effort, 'max');
  assert.throws(() => Kinds.validateNew({ kind: 'codeagent', effort: 'ultra', backends: BACKENDS }), /low \/ medium \/ high \/ max/);
  assert.equal(Kinds.validateNew({ kind: 'claude', effort: 'high', backends: BACKENDS }).effort, 'high');
  assert.throws(() => Kinds.validateNew({ kind: 'claude', effort: 'max', backends: BACKENDS }), /走公司模型时的 --effort 只能是 low \/ medium \/ high/);
  // 5.6.25x 起 Codex 走公司模型也能选 low/medium/high（composerThinkingChip 同口径）；走部门网关仍不生效。
  assert.equal(Kinds.validateNew({ kind: 'codex', effort: 'high', backends: BACKENDS }).effort, 'high');
  assert.throws(() => Kinds.validateNew({ kind: 'codex', effort: 'xhigh', backends: BACKENDS }), /Codex 走公司模型时的 --effort 只能是 low \/ medium \/ high/);
  assert.throws(() => Kinds.validateNew({ kind: 'codex', effort: 'high', backends: [{ ...BACKENDS[1], upstream: 'gateway' }] }), /不生效：Codex 走部门 API 网关时/);
  const local = [{ kind: 'claude', ready: true, route: 'local', models: ['claude-haiku-4-5', 'claude-opus-4-7'] }];
  assert.equal(Kinds.validateNew({ kind: 'claude', model: 'claude-opus-4-7', effort: 'xhigh', backends: local }).effort, 'xhigh');
  assert.throws(() => Kinds.validateNew({ kind: 'claude', model: 'claude-haiku-4-5', effort: 'low', backends: local }), /Haiku 不支持推理档/);
  assert.throws(() => Kinds.validateNew({ kind: 'deepseek-acp', effort: 'high', backends: [{ ...BACKENDS[2], ready: true }] }), /DSH 的思考档随模型在会话里选/);
});

test('session new --kind claude：按 Claude Code 建、带模型与推理档、不选账号；建好自动挂到负责人名下，回执给 actual 与 team', async t => {
  const h = harness(t);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: 'x', account: 'pool-a' }), /--account 只对 CodeAgent 有效/);
  const r = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', model: 'deepseek-v4.1-flash', effort: 'medium', task: '核对一下', title: '核对' });
  assert.equal(h.created[0].kind, 'claude');
  assert.equal(h.created[0].opts.model, 'deepseek-v4.1-flash'); assert.equal(h.created[0].opts.effort, 'medium');
  assert.equal(h.created[0].opts.codeagentAccount, undefined); assert.equal(h.created[0].opts.codeagentModelPick, undefined);
  assert.deepEqual(h.adopted[0], { parentSid: 'lead-0001', sessionId: r.sessionId, kind: 'claude', title: '核对' });
  assert.equal(r.state, 'created'); assert.equal(r.kind, 'claude');
  assert.deepEqual({ kind: r.actual.kind, model: r.actual.model, effort: r.actual.effort, account: r.actual.account }, { kind: 'claude', model: 'deepseek-v4.1-flash', effort: 'medium', account: null });
  assert.match(r.actual.route, /公司模型/);
  assert.deepEqual(r.team, { leadSid: 'lead-0001', memberId: 'm1' });
  assert.match(r.note, /已挂到负责人名下（m1）/);
  // CodeAgent 照旧按号池账号建，并同样挂名下。
  const c = await h.svc.invoke('lead-0001', 'session-new', { task: 'y', effort: 'high' });
  assert.equal(h.created[1].kind, 'codeagent'); assert.equal(h.created[1].opts.codeagentPoolPick, 'pool-a'); assert.equal(h.created[1].opts.effort, 'high');
  assert.equal(c.team.memberId, 'm2');
  const accounts = await h.svc.invoke('lead-0001', 'accounts');
  assert.deepEqual(accounts.backends.map(b => [b.kind, b.ready]), [['claude', true], ['codex', true], ['deepseek-acp', false]], 'hub accounts / models 列出其他后端');
});

test('hub 建出的 Claude Code 成员能用 hub 回话（只给组队成员开放），同队消息自动转走组队通道', async t => {
  const h = harness(t);
  const r = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: '核对' });
  const back = await h.svc.invoke(r.sessionId, 'session-send', { to: 'lead-0001', message: '核对完了', mode: 'wake' });
  assert.equal(back.routedVia, 'team'); assert.equal(back.teamTo, 'lead');
  assert.deepEqual(h.teamCalls.at(-1), { sid: r.sessionId, action: 'send', args: { to: 'lead', message: '核对完了', wake: true } });
  const toMember = await h.svc.invoke('lead-0001', 'session-send', { to: r.sessionId, message: '再查一处' });
  assert.equal(toMember.teamTo, 'm1');
  h.add('claude-9', { kind: 'claude', title: '散户 Claude' });
  await assert.rejects(h.svc.invoke('claude-9', 'sessions'), /只对 CodeAgent 会话和组队成员开放/);
});

test('--note 只留言不叫醒，下一次 --wake 送达时附摘要与原文路径，附过就清；--note 与 --wake 二选一', async t => {
  const h = harness(t);
  const n = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '背景：接口改名了，详见文档', mode: 'note' });
  assert.equal(n.state, 'noted'); assert.equal(h.sent.length, 0, '留言不叫醒');
  const raw = h.svc._state().notes[0].rawPath;
  assert.match(fs.readFileSync(raw, 'utf8'), /接口改名了/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: 'x', note: true, wake: true }), /只能二选一/);
  const w = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '请现在处理 A', mode: 'wake' });
  assert.equal(w.state, 'sent'); assert.equal(w.mode, 'wake');
  assert.match(h.sent[0].text, /请现在处理 A\n\n——顺带知会：别的会话给你的留言 1 条/);
  assert.ok(h.sent[0].text.includes(raw.replace(/\\/g, '/')));
  assert.equal(h.svc._state().notes.length, 0, '附送后清掉');
  const d = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '不写模式' });
  assert.equal(d.modeDefaulted, 'wake', '都不写按 --wake（HUB-H 兼容老用法）');
  assert.doesNotMatch(h.sent[1].text, /顺带知会/);
});

test('留言上限：每个对象 30 条、合计 2 万字；24 小时过期不再附送', async t => {
  const h = harness(t);
  for (let i = 0; i < 30; i++) await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '留言' + i, mode: 'note' });
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '再一条', mode: 'note' }), /上限 30/);
  h.advance(25 * 3600 * 1000);
  await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '醒醒', mode: 'wake' });
  assert.doesNotMatch(h.sent[0].text, /顺带知会/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: 'x'.repeat(19000), mode: 'note' }).then(() =>
    h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: 'y'.repeat(2000), mode: 'note' })), /合计将超过 20000 字/);
});

test('跨项目叫醒：git 仓库不同且无谱系时必须 --reason（6–200 字），对方首行带【跨项目唤醒】；--note 与有谱系的不拦', async t => {
  const h = harness(t);
  const a = path.join(h.dir, 'proj-a'), b = path.join(h.dir, 'proj-b');
  for (const p of [a, b]) fs.mkdirSync(path.join(p, '.git'), { recursive: true });
  h.live.get('lead-0001').cwd = a; h.live.get('other-0002').cwd = path.join(b);
  const err = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '看一下', mode: 'wake' }).catch(e => e);
  assert.equal(err.code, 'cross-project-reason-required');
  assert.match(err.message, /属于不同项目（你在 proj-a，对方在 proj-b）。如只是知会背景请改用 --note/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '看一下', mode: 'wake', reason: '太短' }), /当前 --reason 共 2 字/);
  const ok = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '看一下', mode: 'wake', reason: '两边共用同一个接口定义' });
  assert.equal(ok.crossProject, true);
  assert.match(h.sent[0].text, /【跨项目唤醒 · 来自项目 proj-a · 原因：两边共用同一个接口定义】\n\n看一下$/);
  assert.equal((await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '知会', mode: 'note' })).state, 'noted');
  // 自己经 hub 建出的子会话（有谱系）在别的仓库也不拦。
  const child = await h.svc.invoke('lead-0001', 'session-new', { task: 'z', cwd: b });
  h.teams.clear(); // 去掉组队关系，只剩谱系
  assert.equal((await h.svc.invoke('lead-0001', 'session-send', { to: child.sessionId, message: '继续', mode: 'wake' })).state, 'sent');
  // worktree 的 .git 是文件：指回主仓，同仓不同 worktree 算同一项目。
  const wt = path.join(h.dir, 'wt'); fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(a, '.git', 'worktrees', 'wt')}\n`);
  assert.equal(projectRootOf(wt), projectRootOf(a));
});

test('外队成员不越级直发（错误码 foreign-member，指给它的负责人）；--to front 明确报错', async t => {
  const h = harness(t);
  h.add('lead-x', { title: '别队负责人' });
  h.add('member-x', { title: '别队成员' });
  h.teams.set('lead-x', { leadSid: 'lead-x', members: [{ memberId: 'm1', sid: 'member-x', status: 'active' }] });
  const err = await h.svc.invoke('lead-0001', 'session-send', { to: 'member-x', message: '帮个忙', mode: 'wake' }).catch(e => e);
  assert.equal(err.code, 'foreign-member');
  assert.match(err.message, /目标「别队成员」是外队成员，不能越级直发；请改发给其现任负责人「别队负责人」（lead-x，当前状态：.+），由负责人统筹转达/);
  assert.equal(h.sent.length, 0);
  assert.equal((await h.svc.invoke('lead-0001', 'session-send', { to: 'lead-x', message: '找你们队', mode: 'wake' })).state, 'sent', '发给别队负责人可以');
  const front = await h.svc.invoke('lead-0001', 'session-send', { to: 'front', message: 'x' }).catch(e => e);
  assert.equal(front.code, 'no-front'); assert.match(front.message, /HUB-H 没有前台助理/);
});

test('session cancel：只撤自己发的、还在排队的消息或没附送的留言；--key 也能撤', async t => {
  const h = harness(t);
  h.busy.add('other-0002'); h.live.get('other-0002').status = 'running';
  const q = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '排队的', mode: 'wake', operationKey: 'k1' });
  assert.equal(q.state, 'queued'); assert.match(q.note, new RegExp(`hub session cancel --id ${q.messageId}`));
  h.add('third-0003');
  await assert.rejects(h.svc.invoke('third-0003', 'session-cancel', { id: q.messageId }), /只有原发件会话能撤回这条消息/);
  const c = await h.svc.invoke('lead-0001', 'session-cancel', { key: 'k1', to: 'other-0002' });
  assert.equal(c.state, 'cancelled'); assert.equal(c.messageId, q.messageId);
  h.busy.clear(); h.live.get('other-0002').status = 'idle';
  await h.svc.tick();
  assert.equal(h.sent.length, 0, '撤回后不再送达');
  const n = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '留言', mode: 'note' });
  assert.equal((await h.svc.invoke('lead-0001', 'session-cancel', { id: n.messageId })).mode, 'note');
  const s = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '已送', mode: 'wake' });
  await assert.rejects(h.svc.invoke('lead-0001', 'session-cancel', { id: s.messageId }), /消息当前状态为「已送达」，只能撤回还在排队的消息/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-cancel', {}), /用法/);
});

test('session close：关名下成员（先离队再可恢复休眠），拒绝关自己/负责人/别人名下的；忙时要 --force 且必须写原因；批量先预览；写审计日志', async t => {
  const h = harness(t);
  const r = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: '核对' });
  const self = await h.svc.invoke('lead-0001', 'session-close', { ids: 'lead-0001' });
  assert.match(self.results[0].refused, /找不到会话|不能关自己/);
  const notMine = await h.svc.invoke('lead-0001', 'session-close', { ids: 'other-0002' });
  assert.match(notMine.results[0].refused, /不是你名下的会话/);
  h.add('lead-x'); h.teams.set('lead-x', { leadSid: 'lead-x', members: [] });
  assert.match((await h.svc.invoke('lead-0001', 'session-close', { ids: 'lead-x' })).results[0].refused, /负责人不能被关；要收尾请找用户/);
  h.busy.add(r.sessionId);
  assert.match((await h.svc.invoke('lead-0001', 'session-close', { ids: r.sessionId })).results[0].refused, /正在跑回合.*--force --reason/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-close', { ids: r.sessionId, force: true }), /用 --force 必须写 --reason/);
  h.busy.delete(r.sessionId);
  const preview = await h.svc.invoke('lead-0001', 'session-close', { ids: `${r.sessionId},other-0002` });
  assert.equal(preview.preview, true); assert.match(preview.note, /加 --yes/); assert.equal(h.closed.length, 0);
  const done = await h.svc.invoke('lead-0001', 'session-close', { ids: r.sessionId, reason: '核对完成' });
  assert.equal(done.ok, true); assert.equal(done.results[0].result, 'closed'); assert.equal(done.results[0].memberId, 'm1');
  assert.deepEqual(h.teamCalls.at(-1), { sid: 'lead-0001', action: 'dismiss', args: { memberId: 'm1' } });
  assert.deepEqual(h.closed, [{ id: r.sessionId, opts: { reason: 'team-dismissed' } }]);
  assert.match(done.restore, /hub session send --to <编号> --wake/);
  const log = await h.svc.invoke('lead-0001', 'session-close-log', { tail: 5 });
  assert.equal(log.total, 1);
  assert.deepEqual([log.rows[0].by, log.rows[0].target, log.rows[0].reason, log.rows[0].result], ['lead-000', r.sessionId.slice(0, 8), '核对完成', 'closed']);
  assert.ok(fs.existsSync(path.join(h.dir, 'hub-cli', 'close-audit.jsonl')));
  // 成员不能关别的会话。
  const r2 = await h.svc.invoke('lead-0001', 'session-new', { task: 'b' });
  const r3 = await h.svc.invoke('lead-0001', 'session-new', { task: 'c' });
  assert.match((await h.svc.invoke(r2.sessionId, 'session-close', { ids: r3.sessionId })).results[0].refused, /只有负责人能关闭成员会话/);
});

test('组队服务 adoptHubChild：负责人建 → 挂它名下；非 CodeAgent 成员建 → 挂到负责人名下；CodeAgent 成员建 → 它成为中层', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-adopt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map(), sent = [];
  const add = (id, extra = {}) => sessions.set(id, { id, title: id, kind: 'codeagent', cwd: dir, status: 'idle', ...extra });
  const service = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => ({}), now: () => 1_800_000_000_000,
    listAccounts: () => ({ recommendedId: 'pool-a', rows: [{ id: 'pool-a', usable: true, models: ['GLM-5.2'], modelsAuthoritative: true }] }),
    sessionManager: { getSession: id => sessions.get(id) || null, isAgentTurnActive: () => false, updateSessionMeta: () => {} },
    commandPath: () => path.join(dir, 'hub-team.cmd'), createSession: async () => null,
    submitPrompt: async (sid, text) => { sent.push({ sid, text }); return { ok: true }; } });
  t.after(() => { service.freeze(); service.stop(); });
  add('lead-0001'); add('kid-0001', { kind: 'claude' }); add('kid-0002');
  const a = service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0001', kind: 'claude', title: '核对' });
  assert.deepEqual(a, { ok: true, leadSid: 'lead-0001', memberId: 'm1', final: true });
  const b = service.adoptHubChild({ parentSid: 'kid-0001', sessionId: 'kid-0002', title: '孙会话' });
  assert.deepEqual([b.leadSid, b.memberId, b.fallback], ['lead-0001', 'm2', true], '非 CodeAgent 成员不能当负责人：建的会话挂到它的负责人名下');
  const team = service.teamOfLead('lead-0001');
  assert.deepEqual(team.members.map(m => [m.memberId, m.via, m.manual, m.role]), [['m1', 'hub', true, '负责人用 hub 命令建'], ['m2', 'hub', true, 'm1 用 hub 命令建']]);
  await new Promise(r => setImmediate(r));
  assert.equal(sent.length, 0, '静默挂：不发组队说明、不叫醒负责人（给负责人的抄送只留言）');
  assert.equal(service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0001' }).already, true);
  assert.equal(service.isHubSeat('kid-0002'), true);
  // 多级树：CodeAgent 成员建的会话挂在它自己名下（它成为中层），席位不再摘下。
  add('kid-0004');
  const c = service.adoptHubChild({ parentSid: 'kid-0002', sessionId: 'kid-0004', title: '第三级' });
  assert.deepEqual([c.leadSid, c.memberId], ['kid-0002', 'm1']);
  assert.equal(service.isHubSeat('kid-0002'), true);
  assert.equal(service.treeDepthOf('kid-0004'), 3);
  // 被选为负责人（手动挂成员）：中层照样能带成员，不再报「是别人团队的成员」。
  add('kid-0003');
  service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0003' });
  add('child-x');
  assert.equal(service.attachMember({ leadSid: 'kid-0003', sessionId: 'child-x', task: 't' }).memberId, 'm1');
  assert.equal(service.isHubSeat('kid-0003'), true);
});

test('命令行：--note/--wake 二选一、--reason 透传；cancel / close / close-log 参数；help 同步', () => {
  const send = hubCli.buildRequest(['session', 'send', '--to', 'abc12345', '--wake', '--reason', '共用接口定义', '--message', 'x']);
  assert.deepEqual([send.action, send.args.mode, send.args.reason], ['session-send', 'wake', '共用接口定义']);
  assert.equal(hubCli.buildRequest(['session', 'send', '--to', 'a', '--note', '--message', 'x']).args.mode, 'note');
  assert.throws(() => hubCli.buildRequest(['session', 'send', '--to', 'a', '--note', '--wake', '--message', 'x']), /只能二选一/);
  assert.equal(hubCli.buildRequest(['session', 'send', '--to', 'a', '--message', 'x']).args.mode, undefined);
  const nw = hubCli.buildRequest(['session', 'new', '--kind', 'claude', '--model', 'm', '--effort', 'high', '--task', 't']);
  assert.deepEqual([nw.args.kind, nw.args.model, nw.args.effort], ['claude', 'm', 'high']);
  assert.deepEqual(hubCli.buildRequest(['session', 'cancel', '--key', 'k1', '--to', 'abc']).args, { key: 'k1', to: 'abc' });
  assert.deepEqual(hubCli.buildRequest(['session', 'cancel', '--id', 'hub-send-1']).args, { id: 'hub-send-1' });
  assert.deepEqual(hubCli.buildRequest(['session', 'close', '--id', 'a,b', '--force', '--reason', 'r', '--yes', '--dry-run']).args, { ids: 'a,b', reason: 'r', force: true, yes: true, dryRun: true });
  assert.deepEqual(hubCli.buildRequest(['session', 'close-log', '--tail', '7']), { action: 'session-close-log', args: { tail: 7 } });
  for (const word of ['--kind codeagent|claude|codex|deepseek-acp', '--effort', '--wake|--note', '--reason', 'hub session cancel', 'hub session close', 'hub session close-log', 'HUB-H 没有前台助理']) assert.ok(hubCli.HELP.includes(word), word);
  assert.doesNotMatch(hubCli.HELP, /不开放：关闭会话/);
});

test('用户反馈：hub session read / --watch 读 Claude Code 回复——上游每轮给同一个 message.id、答同样的话时，两轮各算一条', () => {
  const { readFinals } = require('../core/hub-assistant/live-history');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-finals-'));
  try {
    const sid = 'cc-0001', file = path.join(dir, sid + '.jsonl');
    const user = (uuid, text) => ({ type: 'user', sessionId: sid, uuid, timestamp: '2026-12-07T01:00:00Z', message: { role: 'user', content: text } });
    const answer = uuid => ({ type: 'assistant', sessionId: sid, uuid, timestamp: '2026-12-07T01:00:05Z', message: { id: 'chatcmpl-mock', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'MOCK_OK' }] } });
    fs.writeFileSync(file, [user('u1', '任务'), answer('a1'), user('u2', '再确认一次'), answer('a2')].map(r => JSON.stringify(r)).join('\n') + '\n');
    const r = readFinals({ kind: 'claude', ccSessionId: sid, transcriptPath: file, id: 'hub-1' });
    assert.equal(r.available, true);
    assert.equal(r.records.length, 2, '两轮回复都在');
    assert.notEqual(r.records[0].id, r.records[1].id, '--watch 靠 id 变化判断有新回复');
    assert.notEqual(r.records[0].notificationKey, r.records[1].notificationKey, '助理盯会话的通知键也各算一条，不会把第二轮当成已通知');
    const again = readFinals({ kind: 'claude', ccSessionId: sid, transcriptPath: file, id: 'hub-1' });
    assert.deepEqual(again.records.map(x => x.id), r.records.map(x => x.id), '同一份记录重读，id 不变（不会误报新回复）');
    assert.deepEqual(again.records.map(x => x.notificationKey), r.records.map(x => x.notificationKey), '重读时通知键也不变（不会重复通知）');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('卡片模式 Claude Code 落盘记录还没绑定时，退回读内存里的结构化记录（只认答完的回合）', () => {
  const { read } = require('../core/feature-agent-finals');
  const cards = [
    { id: 'u1', role: 'user', text: '任务' },
    { id: 'u1:assistant', role: 'assistant', text: '第一轮答完', stopReason: 'completed', ts: 1, tsEnd: 5 },
    { id: 'u2:assistant', role: 'assistant', text: '还在写…', stopReason: null, ts: 6 },
  ];
  const manager = { getNativeClaude: id => id === 'claude-1' ? { transcript: () => cards } : null };
  const finals = read({ id: 'claude-1', kind: 'claude' }, manager, { read: () => ({ available: false, records: [] }) });
  assert.deepEqual(finals.map(f => [f.id, f.text, f.timestamp]), [['u1:assistant', '第一轮答完', 5]]);
  const disk = read({ id: 'claude-1', kind: 'claude', transcriptPath: 'x.jsonl' }, manager, { read: () => ({ available: true, records: [{ id: 'd1' }] }) });
  assert.deepEqual(disk.map(x => x.id), ['d1'], '落盘记录读得到时照旧以它为准');
});

test('已转组队通道的消息也能撤回：转调 hub team cancel；负责人给成员留言走组队 --note', async t => {
  const h = harness(t);
  const r = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: '核对' });
  const sent = await h.svc.invoke('lead-0001', 'session-send', { to: r.sessionId, message: '先别动', mode: 'wake', operationKey: 'k-team' });
  assert.equal(sent.routedVia, 'team');
  const c = await h.svc.invoke('lead-0001', 'session-cancel', { key: 'k-team' });
  assert.deepEqual(h.teamCalls.at(-1), { sid: 'lead-0001', action: 'cancel', args: { messageId: 'msg-1' } });
  assert.deepEqual([c.state, c.routedVia, c.teamMessageId], ['cancelled', 'team', 'msg-1']);
  assert.equal((await h.svc.invoke('lead-0001', 'session-cancel', { id: sent.messageId })).alreadyCancelled, true);
  const note = await h.svc.invoke('lead-0001', 'session-send', { to: r.sessionId, message: '背景', mode: 'note' });
  assert.deepEqual(h.teamCalls.at(-1).args, { to: 'm1', message: '背景', note: true }, '负责人给成员留言：组队通道的 --note');
  assert.equal(note.noteIgnored, undefined);
  await h.svc.invoke(r.sessionId, 'session-send', { to: 'lead-0001', message: '进展', mode: 'note' });
  assert.deepEqual(h.teamCalls.at(-1).args, { to: 'lead', message: '进展', wake: false }, '成员给负责人留言：不叫醒负责人');
});

test('团队 tab v2 合并：队友回复触发的回合（防成环锁）不能关会话，但能撤回自己排队的消息、看关闭记录；队友回复送达不附留言', async t => {
  let locked = false;
  const h = harness(t, { extraDeps: { teammates: () => ({ isLocked: () => locked }) } });
  const r = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: '核对' });
  h.busy.add('other-0002'); h.live.get('other-0002').status = 'running';
  const q = await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '排队', mode: 'wake' });
  locked = true;
  await assert.rejects(h.svc.invoke('lead-0001', 'session-close', { ids: r.sessionId, reason: 'x' }), /由队友的回复或状态通知触发/);
  await assert.rejects(h.svc.invoke('lead-0001', 'session-new', { task: 'x' }), /由队友的回复或状态通知触发/, '251 原有的锁照旧');
  assert.equal((await h.svc.invoke('lead-0001', 'session-cancel', { id: q.messageId })).state, 'cancelled', '撤回只会让事情变少，不进锁');
  assert.equal(typeof (await h.svc.invoke('lead-0001', 'session-close-log', {})).total, 'number');
  locked = false;
  h.busy.clear(); h.live.get('other-0002').status = 'idle';
  await h.svc.invoke('lead-0001', 'session-send', { to: 'other-0002', message: '留言', mode: 'note' });
  const d = await h.svc.deliver({ sessionId: 'other-0002', text: '【队友回复】原文' });
  assert.equal(d.state, 'sent');
  assert.equal(h.sent.at(-1).text, '【队友回复】原文', '队友回复原样送达，不附本机留言');
  assert.equal(h.svc._state().notes.length, 1, '留言留到下一次会话之间的叫醒');
});

test('审查 m68 P1-4 / AG P1-1：只读成员不能 hub session new；受守卫成员建出的会话启动即挂守卫、按成员启动，并继承 access', async t => {
  const h = harness(t);
  // AG 探针 RO_CLAUDE_MEMBER_NEW 的复现：Team A 的只读 Claude 审查成员。
  h.add('lead-aaaa', { title: 'A 队负责人' }); h.add('ro-claude', { kind: 'claude', title: '只读审查' }); h.add('rw-claude', { kind: 'claude', title: '写成员' });
  h.teams.set('lead-aaaa', { leadSid: 'lead-aaaa', members: [{ memberId: 'm1', sid: 'ro-claude', status: 'active', access: 'read' }, { memberId: 'm2', sid: 'rw-claude', status: 'active' }], messages: [] });
  await assert.rejects(h.svc.invoke('ro-claude', 'session-new', { kind: 'codeagent', task: 'write a file for me' }), /只读成员不能建会话/);
  assert.equal(h.created.length, 0, '只读成员没建出任何会话');
  const r = await h.svc.invoke('rw-claude', 'session-new', { kind: 'codeagent', task: 'git push origin main' });
  const opts = h.created.at(-1).opts;
  assert.deepEqual([opts.memberGuard, opts.hubTeamMember], [true, true], '启动叠加文件就挂成员守卫，不靠事后进名册');
  assert.equal(h.adopted.at(-1).access, 'write');
  const child = h.teams.get('lead-aaaa').members.find(m => m.sid === r.sessionId);
  assert.deepEqual([child.access, child.via], ['write', 'hub'], '挂进 A 队名册，守卫按名册 access 判');
  // 负责人自己建的不加成员守卫（负责人本身不受守卫）。
  await h.svc.invoke('lead-aaaa', 'session-new', { task: 'x' });
  assert.equal(h.created.at(-1).opts.memberGuard, undefined);
});

test('组队服务 adoptHubChild 继承 access（守卫按名册判只读 / 可写）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-adopt-access-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sessions = new Map(), add = (id, kind = 'claude') => sessions.set(id, { id, title: id, kind, cwd: dir, status: 'idle' });
  const service = createTeamService({ company: true, getHubDataDir: () => dir, getConfig: () => ({}), now: () => 1_800_000_000_000,
    listAccounts: () => ({ rows: [] }), sessionManager: { getSession: id => sessions.get(id) || null, isAgentTurnActive: () => false, updateSessionMeta: () => {} },
    commandPath: () => '', createSession: async () => null, submitPrompt: async () => ({ ok: true }) });
  t.after(() => { service.freeze(); service.stop(); });
  // 负责人只能是 CodeAgent（审查 r1 P1-4①：非 CodeAgent 顶层会话建的会话不再挂成它的下级）。
  add('lead-0001', 'codeagent'); add('kid-0001'); add('kid-0002'); add('kid-0003');
  service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0001', access: 'write' });
  service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0002', access: 'bogus' });
  service.adoptHubChild({ parentSid: 'lead-0001', sessionId: 'kid-0003', access: 'read' });
  const ms = service.teamOfLead('lead-0001').members;
  assert.equal(ms[0].access, 'write');
  // 审查 r1 P2-2：不认的值按可写落名册（显式写上，移动时不被 inferAccess 误降成只读）。
  assert.equal(ms[1].access, 'write', '只认 read / write，其余按可写');
  assert.equal(ms[2].access, 'read');
});

test('审查 m68 P2-3 / AG P2-2：组队成员 hub session read 只能读本队负责人和本队成员；负责人和不在队的会话不受限', async t => {
  const h = harness(t);
  // AG 探针 CROSS_TEAM_READ 的复现：A 队 Claude 成员读 B 队 Claude 成员的回复。
  h.add('lead-aaaa'); h.add('a-claude', { kind: 'claude' }); h.add('a-mate', { kind: 'codeagent' });
  h.add('lead-bbbb'); h.add('b-claude', { kind: 'claude' });
  h.teams.set('lead-aaaa', { leadSid: 'lead-aaaa', members: [{ memberId: 'm1', sid: 'a-claude', status: 'active' }, { memberId: 'm2', sid: 'a-mate', status: 'active' }], messages: [] });
  h.teams.set('lead-bbbb', { leadSid: 'lead-bbbb', members: [{ memberId: 'm1', sid: 'b-claude', status: 'active' }], messages: [] });
  await assert.rejects(h.svc.invoke('a-claude', 'session-read', { id: 'b-claude' }), /只能读本队负责人和本队成员/);
  await assert.rejects(h.svc.invoke('a-claude', 'session-read', { id: 'lead-bbbb' }), /只能读本队负责人和本队成员/);
  await assert.rejects(h.svc.invoke('a-claude', 'session-read', { id: 'other-0002' }), /只能读本队负责人和本队成员/, '不在任何队的会话成员也不能读');
  assert.equal((await h.svc.invoke('a-claude', 'session-read', { id: 'lead-aaaa' })).id, 'lead-aaaa');
  assert.equal((await h.svc.invoke('a-claude', 'session-read', { id: 'a-mate' })).id, 'a-mate');
  assert.equal((await h.svc.invoke('lead-aaaa', 'session-read', { id: 'b-claude' })).id, 'b-claude', '负责人不受限');
  assert.equal((await h.svc.invoke('other-0002', 'session-read', { id: 'b-claude' })).id, 'b-claude', '不在队里的会话不受限');
});

test('审查 AG P2-3：close-log 只给调用方自己关过的记录；已转组队通道的记录 24 小时内保留，--key 仍找得到', async t => {
  const h = harness(t);
  const r1 = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: 'a' });
  await h.svc.invoke('lead-0001', 'session-close', { ids: r1.sessionId, reason: 'A 关的' });
  h.add('lead-x'); const r2 = await h.svc.invoke('lead-x', 'session-new', { kind: 'claude', task: 'b' });
  await h.svc.invoke('lead-x', 'session-close', { ids: r2.sessionId, reason: 'X 关的' });
  const mine = await h.svc.invoke('lead-0001', 'session-close-log', {});
  assert.deepEqual(mine.rows.map(r => r.reason), ['A 关的']); assert.equal(mine.total, 1);
  assert.deepEqual((await h.svc.invoke('lead-x', 'session-close-log', {})).rows.map(r => r.reason), ['X 关的']);
  const r3 = await h.svc.invoke('lead-0001', 'session-new', { kind: 'claude', task: 'c' });
  const sent = await h.svc.invoke('lead-0001', 'session-send', { to: r3.sessionId, message: '先别动', mode: 'wake', operationKey: 'late' });
  assert.equal(sent.routedVia, 'team');
  h.advance(2 * 3600 * 1000);
  await h.svc.tick(); // 巡检会裁剪 outbox
  assert.ok(h.svc._state().outbox.some(x => x.id === sent.messageId), '2 小时后记录还在（原来 1 小时就裁掉）');
  const c = await h.svc.invoke('lead-0001', 'session-cancel', { key: 'late' });
  assert.deepEqual([c.state, c.routedVia], ['cancelled', 'team'], '超过 1 小时仍能按 --key 转调组队撤回');
});

test('审查 AG P2-1：main.js 本批注释不含内部称呼', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  assert.match(src, /2026-12-06 对齐上游版本：建会话可选后端/);
  // 公开版规则扫描这一行的断言在 unit-team-seal-scan（公开版不带 tools/public-edition，那份测试整份排除）。
});

test('AG 窄复审 P2-1：离队的前队友不算本队成员，成员不能再读它；休眠的成员仍可读', async t => {
  const h = harness(t);
  // 探针复现：m-old 从 A 队离队后加入 B 队，A 队成员仍能读它。
  h.add('lead-aaaa'); h.add('a-claude', { kind: 'claude' }); h.add('m-old', { kind: 'codeagent' }); h.add('a-sleep', { kind: 'codeagent' });
  h.add('lead-bbbb');
  h.teams.set('lead-aaaa', { leadSid: 'lead-aaaa', members: [{ memberId: 'm1', sid: 'a-claude', status: 'active' },
    { memberId: 'm2', sid: 'm-old', status: 'dismissed' }, { memberId: 'm3', sid: 'a-sleep', status: 'dormant' }], messages: [] });
  h.teams.set('lead-bbbb', { leadSid: 'lead-bbbb', members: [{ memberId: 'm1', sid: 'm-old', status: 'active' }], messages: [] });
  await assert.rejects(h.svc.invoke('a-claude', 'session-read', { id: 'm-old' }), /只能读本队负责人和本队成员/);
  assert.equal((await h.svc.invoke('a-claude', 'session-read', { id: 'a-sleep' })).id, 'a-sleep', '休眠成员仍在队里');
  assert.equal((await h.svc.invoke('a-claude', 'session-read', { id: 'lead-aaaa' })).id, 'lead-aaaa');
});
