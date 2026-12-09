'use strict';
// Issue #826 / 反馈雷达 #2（2026-12-09）：会话固定在建会话时的线路后，「公司模型 ⇄ API 网关」在会话里切不过去，只能新建会话或重启软件。
// 会话内模型菜单多一组「换到另一条线路」：选了就按新线路重启本会话、接着原对话（core/session-route-switch.js）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const rs = require('../core/session-route-switch');

const env = { companyCli: true, gatewayConfigured: true, companyModels: ['GLM-5.2-WX', 'deepseek-v4.1-flash-1017'],
  gatewayModels: id => (id === 'default' ? ['glm-5.3-flash', 'deepseek-v4.1-flash'] : []) };
const company = { id: 's1', kind: 'claude', companyRoute: 'proxy', currentModel: { id: 'GLM-5.2-WX' } };
const gateway = { id: 's2', kind: 'claude', companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'default', currentModel: { id: 'deepseek-v4.1-flash' } };

test('公司模型会话：另一条线路是 API 网关（默认源），列网关模型', () => {
  const t = rs.crossRouteTarget(company, env);
  assert.equal(t.target, 'gateway');
  assert.equal(t.gatewayId, 'default');
  assert.deepEqual(t.models, ['glm-5.3-flash', 'deepseek-v4.1-flash']);
});

test('网关会话：另一条线路是公司模型，列公司模型', () => {
  const t = rs.crossRouteTarget(gateway, env);
  assert.equal(t.target, 'company');
  assert.deepEqual(t.models, env.companyModels);
});

test('没配网关 key、不是公司版、非 Claude Code、组队/群聊/来访/只读会话：不给跨线路', () => {
  assert.equal(rs.crossRouteTarget(company, { ...env, gatewayConfigured: false }), null);
  assert.equal(rs.crossRouteTarget(gateway, { ...env, companyCli: false }), null);
  assert.equal(rs.crossRouteTarget({ ...company, kind: 'codex' }, env), null);
  assert.equal(rs.crossRouteTarget({ ...company, companyRoute: 'local' }, env), null);
  for (const extra of [{ meetingId: 'm' }, { hubTeamMember: true }, { visitorAccess: 'x' }, { readOnly: true }, { featureAgent: 'a' }, { purpose: 'ppt' },
    { teamRole: 'member' }, { groupChatMember: true }, { memberReadOnly: true }, { nativeSharedControl: true }, { visitorFp: 'f' }, { researchSessionId: 'r' }]) {
    assert.equal(rs.crossRouteTarget({ ...company, ...extra }, env), null, JSON.stringify(extra));
  }
});

test('结构化会话：主通道管着（能冷重启）才给；不能按新参数重启的不给', () => {
  const sj = { ...company, runtimeBackend: 'claude-stream-json' };
  assert.equal(rs.crossRouteTarget(sj, env), null);
  assert.equal(rs.crossRouteTarget(sj, { ...env, restartable: true })?.target, 'gateway');
  assert.equal(rs.crossRouteTarget(company, { ...env, restartable: false }), null);
});

test('重启覆盖：换到公司模型要清掉网关上游与源；换到网关要带源 id', () => {
  assert.deepEqual(rs.overridesFor({ target: 'company' }, 'GLM-5.2-WX'),
    { companyRoute: 'proxy', companyUpstream: '', companyGatewayId: '', model: 'GLM-5.2-WX' });
  assert.deepEqual(rs.overridesFor({ target: 'gateway', gatewayId: 'default' }, 'glm-5.3-flash'),
    { companyRoute: 'proxy', companyUpstream: 'gateway', companyGatewayId: 'default', model: 'glm-5.3-flash' });
});

test('核对：重启后线路与模型都对上才算切成', () => {
  assert.equal(rs.verify({ ...gateway, currentModel: { id: 'glm-5.3-flash' } }, { target: 'gateway' }, 'glm-5.3-flash'), true);
  assert.equal(rs.verify({ ...company, currentModel: { id: 'GLM-5.2-WX' } }, { target: 'company' }, 'GLM-5.2-WX'), true);
  assert.equal(rs.verify({ ...company, currentModel: { id: 'GLM-5.2-WX' } }, { target: 'gateway' }, 'GLM-5.2-WX'), false);
  assert.equal(rs.verify({ ...gateway, currentModel: { id: 'deepseek-v4.1-flash' } }, { target: 'gateway' }, 'glm-5.3-flash'), false);
  assert.equal(rs.verify(null, { target: 'gateway' }, 'x'), false);
});

test('审查 P2-1：换到网关后核对源 id', () => {
  assert.equal(rs.verify({ ...gateway, companyGatewayId: 'other', currentModel: { id: 'glm-5.3-flash' } }, { target: 'gateway', gatewayId: 'default' }, 'glm-5.3-flash'), false);
  assert.equal(rs.verify({ ...gateway, companyGatewayId: '', currentModel: { id: 'glm-5.3-flash' } }, { target: 'gateway', gatewayId: 'default' }, 'glm-5.3-flash'), true);
});
