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
test('默认模型测速不通：换第一个没测出问题的；全都不通时仍用默认', () => {
  const mark = bad => list.map(m => (bad.includes(m.id) ? { ...m, ok: false } : m));
  const run = bad => pick({ ...fresh, gatewayModels: mark(bad), gatewayModel: 'deepseek-v4.1-flash' }).model;
  assert.equal(run(['deepseek-v4.1-flash']), 'qwen-aw-35b');
  assert.equal(run(['deepseek-v4.1-flash', 'qwen-aw-35b']), 'glm-5.3-flash');
  assert.equal(run(list.map(m => m.id)), 'deepseek-v4.1-flash');
  assert.equal(pick({ ...fresh, gatewayModels: mark(['qwen-aw-35b']) }).model, 'deepseek-v4.1-flash', '没给默认模型时也避开测速不通的第一项');
});
test('用户自己存过的网关模型优先于来源默认模型', () => {
  const saved = { ...fresh, companyDefault: false, backend: 'proxy', upstream: 'gateway', gatewayModels: list, gatewayModel: 'deepseek-v4.1-flash' };
  assert.equal(pick({ ...saved, model: 'glm-5.3-flash' }).model, 'glm-5.3-flash');
  assert.equal(pick({ ...saved, model: 'gone' }).model, 'deepseek-v4.1-flash');
});

test('398：存的默认源停用后（清单为空）不再选中它——同名模型的其他源、第一个可用源、公司模型、自有，依次找', () => {
  const saved = { backend: 'proxy', upstream: 'gateway', model: 'm-old', gatewayModels: [], own: { backend: 'local', model: '' } };
  const src = (id, ...models) => ({ id, label: id, models: models.map(m => ({ id: m })) });
  const run = (p, installed = true) => cards.defaultPick('claude', { ...saved, ...p }, { codeagentInstalled: installed });
  assert.deepEqual(run({ apiSources: [src('a', 'x'), src('b', 'y', 'm-old')], companyModels: [{ id: 'GLM' }] }), { source: 'gateway', gatewayId: 'b', model: 'm-old' });
  assert.deepEqual(run({ apiSources: [src('a', 'x')], companyModels: [{ id: 'GLM' }] }), { source: 'gateway', gatewayId: 'a', model: 'x' });
  assert.deepEqual(run({ companyModels: [{ id: 'GLM' }] }), { source: 'company', model: 'GLM' });
  assert.deepEqual(run({ companyModels: [{ id: 'GLM' }] }, false), { source: 'own', model: '' }, '没装 CodeAgent 时不选公司模型');
  assert.deepEqual(run({ apiSources: [{ id: 'a', label: 'a', models: [{ id: 'm-old', ok: false }, { id: 'x' }] }] }), { source: 'gateway', gatewayId: 'a', model: 'x' }, '同名的测速不通就用没测出问题的');
  // DSH 填过自有接口：选自有卡，不再停在没有的来源上
  const dsh = { ...saved, own: { backend: 'api', model: 'own-m', models: ['own-m'] } }, dshPick = cards.defaultPick('deepseek-acp', dsh, { codeagentInstalled: false });
  assert.deepEqual(dshPick, { source: 'own', model: 'own-m' });
  assert.equal(cards.cardsFor('deepseek-acp', dsh, null, dshPick, { codeagentInstalled: false }).filter(c => c.checked).length, 1);
  // 选中的那张卡真的画得出来
  const p = { ...saved, apiSources: [src('a', 'x')] };
  assert.equal(cards.cardsFor('claude', p, null, cards.defaultPick('claude', p, {})).filter(c => c.checked).length, 1);
  // 默认源还在：照旧
  assert.deepEqual(run({ gatewayModels: [{ id: 'm-old' }], apiSources: [src('a', 'x')] }), { source: 'gateway', gatewayId: 'default', model: 'm-old' });
});

test('398：记住的成员点名的来源没了要说得出原因；还在、或设置没读到就不拦', () => {
  const provider = { gatewayModels: [{ id: 'g' }], apiSources: [{ id: 'b', label: 'B', models: [{ id: 'y' }] }], apiProfiles: [{ id: 'p1' }] };
  const why = (spec, p = provider) => cards.sourceProblem(spec, p);
  assert.equal(why({ companyGatewayId: 'b', model: 'y' }), '');
  assert.equal(why({ companyGatewayId: 'default', model: 'g' }), '');
  assert.equal(why({ model: 'y' }), '');
  assert.equal(why({ companyGatewayId: 'gone', model: 'y' }, null), '');
  assert.match(why({ companyGatewayId: 'gone', model: 'y' }), /已停用或删除/);
  assert.match(why({ companyGatewayId: 'default', model: 'g' }, { ...provider, gatewayModels: [] }), /已停用或删除/);
  assert.match(why({ companyGatewayId: 'b', model: 'z' }), /已没有模型 z/);
  assert.match(why({ detail: { cliApiProfileId: 'p2' } }), /账号已删除/);
  assert.equal(why({ detail: { cliApiProfileId: 'p1' } }), '');
});
