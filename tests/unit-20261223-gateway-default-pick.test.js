'use strict';
// 没装 CodeAgent 的用户加完第一把 Key：启动中心默认模型要用这个来源验证过的默认模型，不能取清单第一项
// （12-23 真实界面：Token 页写默认 deepseek-v4.1-flash，启动中心却选了 qwen-aw-35b，后者开着思考时常常没有正文）。
const test = require('node:test');
const assert = require('node:assert/strict');
const cards = require('../renderer/launch-model-cards');
const list = ['qwen-aw-35b', 'deepseek-v4.1-flash', 'glm-5.3-flash'].map(id => ({ id, label: id }));
const fresh = { backend: 'local', companyDefault: true, model: '', own: { backend: 'local', model: '' }, companyModels: [] };
const pick = p => cards.defaultPick('claude', p, { codeagentInstalled: false });

test('默认来源：选它自己的默认模型', () => {
  assert.deepEqual(pick({ ...fresh, gatewayModels: list, gatewayModel: 'deepseek-v4.1-flash' }), { source: 'gateway', gatewayId: 'default', model: 'deepseek-v4.1-flash' });
});
test('只有别的命名来源：同样选它自己的默认模型', () => {
  assert.deepEqual(pick({ ...fresh, apiSources: [{ id: 'team_a', label: 'A', model: 'glm-5.3-flash', models: list }] }), { source: 'gateway', gatewayId: 'team_a', model: 'glm-5.3-flash' });
});
test('默认模型没被勾选展示、或来源没给默认模型：退回第一项', () => {
  assert.equal(pick({ ...fresh, gatewayModels: list, gatewayModel: 'not-listed' }).model, 'qwen-aw-35b');
  assert.equal(pick({ ...fresh, gatewayModels: list }).model, 'qwen-aw-35b');
});
test('用户自己存过的网关模型优先于来源默认模型', () => {
  const saved = { ...fresh, companyDefault: false, backend: 'proxy', upstream: 'gateway', gatewayModels: list, gatewayModel: 'deepseek-v4.1-flash' };
  assert.equal(pick({ ...saved, model: 'glm-5.3-flash' }).model, 'glm-5.3-flash');
  assert.equal(pick({ ...saved, model: 'gone' }).model, 'deepseek-v4.1-flash');
});
