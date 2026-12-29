'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const driver = require('../core/coding-driver');
const { withDriverRules } = require('../core/team-guide');
const { createPeer } = require('../core/hub-cli/coding-peer');
const { harness, PLAN } = require('./helpers/team-tree-harness');
const coding = driver.enabled() ? test : test.skip;
const other = 'deepseek-v4.1-flash-1017';
// Values recorded from the launch center for a new Codex card. A sandbox name alone
// cannot distinguish "ask me" from a read-only session.
const card = { kind: 'codex', runtimeBackend: 'codex-app-server', status: 'idle',
  companyRoute: 'proxy', permissionMode: 'default', codexSandbox: 'read-only',
  codexApprovalPolicy: 'on-request', currentModel: { id: 'GLM-5.2-WX' } };
const review = { sub: 'run', other: true, task: '核对重开的历史时序。', seconds: 2 };
const routes = {
  company: { companyUpstream: 'company' },
  gateway: { companyUpstream: 'gateway', companyGatewayId: 'src_1234abcd', currentModel: { id: 'GLM-5.3' } },
};

for (const [source, patch] of Object.entries(routes)) {
  coding('Codex 编辑前确认 · ' + source + ' 有组队指路，等待人工批准，成员继续确认', async t => {
    const h = harness(t, { autoApproveLeads: true });
    const s = h.add('codex-approve', { ...card, ...patch });
    assert.match(withDriverRules(s, null)?.content || '', /hub team propose/);
    assert.ok(driver.canLead(s));
    const proposed = await h.team.invoke(s.id, 'propose', PLAN);
    assert.equal(proposed.status, 'pending');
    assert.equal(h.created(), 0);
    assert.equal((await h.team.invoke(s.id, 'propose', PLAN)).status, 'duplicate');
    assert.equal(h.sent.length, 0);
    const decision = { leadSid: s.id, planId: proposed.planId, approve: true };
    await assert.rejects(h.team.decide({ ...decision, byRule: true }));
    assert.equal(h.created(), 0);
    await h.team.decide(decision);
    assert.equal(h.created(), 1);
    const member = h.team.teamOfLead(s.id).members[0];
    assert.equal(h.sessions.get(member.sid).permissionMode, 'default');
    assert.equal(s.codexSandbox, 'read-only');
    assert.equal(s.codexApprovalPolicy, 'on-request');
    assert.equal((await h.team.invoke(s.id, 'propose', PLAN)).status, 'duplicate');
    assert.equal(h.created(), 1);
    await assert.rejects(h.hub.invoke(s.id, 'job', { sub: 'run' }));
  });
  coding('Codex 编辑前确认 · ' + source + ' 单次复核只交文字，重查不重发', async t => {
    const session = { ...card, ...patch, kind: 'codex-resume' };
    let calls = 0;
    const peer = createPeer({ getSession: () => session, resolve: s => {
      assert.equal(s.companyUpstream, source);
      return { models: [s.currentModel.id, other], source, gatewayId: s.companyGatewayId };
    }, run: async () => { calls++; return { model: other, content: '建议核对延时。', finish: 'stop' }; } });
    t.after(() => peer.stop());
    assert.match(withDriverRules(session, null)?.content || '', /hub peer run/);
    const result = await peer.invoke('a', review);
    assert.equal(result.status, 'done');
    assert.equal(result.actualModel, other);
    assert.equal((await peer.invoke('a', review)).duplicate, true);
    assert.equal(calls, 1);
  });
}

coding('Codex 只有普通卡片能按次确认，权限和来源不完整时不建队也不传材料', async t => {
  const h = harness(t, { autoApproveLeads: true });
  let count = 0, calls = 0;
  const peer = createPeer({ getSession: sid => h.sessions.get(sid),
    resolve: () => ({ models: [card.currentModel.id, other], source: 'company' }),
    run: async () => { calls++; return { model: other, content: '意外调用', finish: 'stop' }; } });
  t.after(() => peer.stop());
  for (const patch of [ { permissionMode: undefined }, { permissionMode: 'plan' },
    { permissionMode: 'bypassPermissions' }, { codexApprovalPolicy: undefined }, { codexApprovalPolicy: 'never' },
    { runtimeBackend: undefined }, { runtimeBackend: 'pty' }, { kind: 'claude' }, { kind: 'deepseek-acp' },
    { readOnly: true }, { memberReadOnly: true }, { memberAccess: 'read' }, { hubTeamMember: true },
    { meetingId: 'room' }, { visitorAccess: true }, { hiddenFromSidebar: true }, { purpose: 'teammate-visitor' },
    { autonomous: true }, { companyRoute: 'local' }, { companyUpstream: 'own' }, { codeagentRemote: true },
    { companyGatewayId: 'unknown' }, { status: 'dormant' } ]) {
    const s = h.add('restricted-' + (++count), { ...card, ...patch });
    assert.equal(withDriverRules(s, null), null, JSON.stringify(patch));
    await assert.rejects(h.team.invoke(s.id, 'propose', PLAN));
    await assert.rejects(peer.invoke(s.id, review));
  }
  assert.equal(h.created(), 0);
  assert.equal(calls, 0);
});

coding('Codex 计划提交后身份改变或用户拒绝，不唤起成员', async t => {
  const h = harness(t, { autoApproveLeads: true });
  const lead = h.add('codex-changed', card);
  const { planId } = await h.team.invoke(lead.id, 'propose', PLAN);
  const key = { planId, leadSid: lead.id };
  lead.readOnly = true;
  await assert.rejects(h.team.decide({ ...key, approve: true }));
  assert.equal((await h.team.decide({ ...key, approve: false })).status, 'rejected');
  assert.equal(h.created(), 0);
});

coding('完全放行的负责人沿用原本的组队设置', async t => {
  const h = harness(t, { autoApproveLeads: true });
  const lead = h.add('codex-normal', { ...card, permissionMode: 'bypassPermissions',
    codexSandbox: 'danger-full-access', codexApprovalPolicy: 'never' });
  assert.equal((await h.team.invoke(lead.id, 'propose', PLAN)).status, 'approved');
  assert.equal(h.created(), 1);
  const member = h.team.teamOfLead(lead.id).members[0];
  assert.equal(h.sessions.get(member.sid).permissionMode, undefined);
});

for (const kind of ['codex','claude','deepseek-acp','codeagent']) {
  coding(kind + ' 普通负责人提交后若改为只读，旧计划不能继续招募', async t => {
    const h = harness(t);
    const lead = h.add('changed-' + kind, { kind, companyRoute: 'proxy', permissionMode: 'bypassPermissions' });
    const plan = await h.team.invoke(lead.id, 'propose', PLAN);
    assert.equal(plan.status, 'pending');
    lead.permissionMode = 'plan';
    const key = { leadSid: lead.id, planId: plan.planId };
    await assert.rejects(h.team.decide({ ...key, approve: true }), /权限|只读/);
    assert.equal(h.created(), 0);
    assert.equal((await h.team.decide({ ...key, approve: false })).status, 'rejected');
  });
}
