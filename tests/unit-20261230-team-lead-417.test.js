'use strict';
// 2026-12-30：5.6.417 就能带队的 CodeAgent（目录保护、场景、自主模式）和休眠会话，升级后被新加的检查挡掉。
const assert = require('node:assert/strict');
const driver = require('../core/coding-driver');
const { teamGuideFor } = require('../core/team-guide');
const { harness, PLAN } = require('./helpers/team-tree-harness');
const coding = driver.enabled() ? require('node:test') : require('node:test').skip;
const kinds = ['deepseek-acp', 'claude', 'codex'];

coding('开了目录保护、选了场景、自主模式的 CodeAgent 照旧能招人，也在上级列表里', async t => {
  const h = harness(t);
  let i = 0;
  for (const patch of [{ workspaceGuard: true }, { purpose: 'scene-invest' }, { purpose: 'scene-invest', systemPromptFile: 'x.md' },
    { sceneId: 'coding' }, { autonomous: true }]) {
    const s = h.add('old-lead-' + (++i), { ...patch, kind: i % 2 ? 'codeagent' : 'codeagent-resume' });
    const r = await h.team.invoke(s.id, 'propose', PLAN);
    assert.ok(r.planId, JSON.stringify(patch));
    await h.team.decide({ leadSid: s.id, planId: r.planId, approve: true });
    assert.ok(h.team.leadOptions().some(o => o.sid === s.id), JSON.stringify(patch));
  }
});

coding('权限、来访、远程、群聊、后台会话照旧不能带队；其他工具开了目录保护也不行', async t => {
  const h = harness(t);
  let i = 0;
  const base = { workspaceGuard: true };
  for (const patch of [{ purpose: 'teammate-visitor' }, { visitorAccess: 'read' }, { codeagentRemote: true }, { meetingId: 'room' }, { purpose: 'company-assistant', autonomous: true },
    { hiddenFromSidebar: true, autonomous: true }, { permissionMode: 'plan' }, { readOnly: true }, { memberAccess: 'read' }, { memberReadOnly: true }, { apiGatewayRoute: true }]) {
    const s = h.add('no-lead-' + (++i), { ...base, ...patch });
    await assert.rejects(h.team.invoke(s.id, 'propose', PLAN), undefined, JSON.stringify(patch));
  }
  for (const kind of kinds) for (const patch of [{ workspaceGuard: true }, { purpose: 'scene-invest' }, { autonomous: true }]) {
    const s = h.add('no-lead-' + (++i), { kind, companyRoute: 'proxy', ...patch });
    await assert.rejects(h.team.invoke(s.id, 'propose', PLAN), undefined, kind + JSON.stringify(patch));
  }
  assert.equal(h.created(), 0);
});

coding('休眠的 CodeAgent 能挂下级；休眠的其他工具仍要先打开', async t => {
  const h = harness(t);
  h.add('dorm-0001', { status: 'dormant' }); h.add('dorm-0002', { status: 'dormant', workspaceGuard: true }); h.add('dorm-0003', { status: 'dormant', visitorAccess: 'read' });
  for (const id of ['kid-0001', 'kid-0002', 'kid-0003', 'kid-0004']) h.add(id);
  assert.deepEqual((await h.team.attachSessions({ parentSid: 'dorm-0001', sids: ['kid-0001'] })).attached, ['kid-0001']);
  assert.deepEqual((await h.team.attachSessions({ parentSid: 'dorm-0002', sids: ['kid-0002'] })).attached, ['kid-0002']);
  assert.equal((await h.team.attachSessions({ parentSid: 'dorm-0003', sids: ['kid-0003'] })).rejected[0].code, 'kind');
  h.add('dorm-codex', { kind: 'codex', companyRoute: 'proxy', status: 'dormant' });
  assert.equal((await h.team.attachSessions({ parentSid: 'dorm-codex', sids: ['kid-0004'] })).rejected[0].code, 'kind');
});

coding('目录保护的 CodeAgent 仍带组队指路，单次复核不放开', async t => {
  const h = harness(t);
  const s = h.add('guard-0001', { workspaceGuard: true });
  assert.ok(teamGuideFor(s));
  assert.equal(teamGuideFor({ ...s, hubTeamMember: true }), null);
  assert.equal(teamGuideFor({ ...s, autonomous: true }), null);
  assert.equal(teamGuideFor({ kind: 'claude', companyRoute: 'proxy', workspaceGuard: true }), null);
  await assert.rejects(h.hub.invoke(s.id, 'peer', { sub: 'models' }));
});
