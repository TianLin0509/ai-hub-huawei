'use strict';
// 2026-12-17 回归：Qwen Code 卡片会话的模型下拉项是「hub-company/<模型>」（core/qwen-acp-profile.js qwenModelOptions），
// 点了原样下发给 qwen；qwen 只认裸模型名 → 一律「Harness 未提供配置值 / 未声明可确认的配置」。
// 同线路要去前缀能切；跨线路明确说要新建会话；下拉只列同线路的。
const test = require('node:test');
const assert = require('node:assert/strict');
const { AcpSession } = require('../core/acp-session');
const cards = require('../renderer/launch-model-cards');

function qwen({ shape }) {
  const s = Object.create(AcpSession.prototype);
  const calls = [];
  const models = ['glm-5.2', 'qwen3.8-27b'];
  let modelOpt = { id: 'model', category: 'model', currentValue: 'glm-5.2(openai)', options: models.map(m => ({ value: m + '(openai)', name: m })) };
  Object.assign(s, {
    options: { kind: 'qwen', model: 'glm-5.2', hubModel: 'hub-company/glm-5.2', relaxedModelNames: true },
    currentModel: 'glm-5.2', threadId: 't1', active: false, configuring: false, bootstrapping: false,
    configOptions: shape === 'config' ? [modelOpt] : [],
    models: shape === 'models' ? { currentModelId: 'glm-5.2', availableModels: models.map(modelId => ({ modelId, name: modelId })) } : null,
    client: { request: async (method, params) => {
      calls.push([method, params]);
      if (params.configId === 'model') modelOpt = { ...modelOpt, currentValue: params.value };
      return { configOptions: [modelOpt] };
    } },
    start: async () => {}, apply() {}, persist() {}, emit() {},
  });
  return { s, calls };
}

for (const shape of ['config', 'models']) {
  test(`Qwen 卡片（${shape === 'config' ? '配置项' : 'availableModels'}）：同线路带前缀的下拉项能切，下发裸名，会话记带前缀的 id`, async () => {
    const { s, calls } = qwen({ shape });
    const r = await s.configure({ model: 'hub-company/qwen3.8-27b' });
    assert.equal(r.ok, true);
    assert.equal(r.modelId, 'hub-company/qwen3.8-27b');
    const sent = calls.at(-1)[1];
    assert.equal(sent.value || sent.modelId, shape === 'config' ? 'qwen3.8-27b(openai)' : 'qwen3.8-27b');
  });
}

test('Qwen 卡片：跨线路的项明确提示新建会话，不下发', async () => {
  const { s, calls } = qwen({ shape: 'config' });
  await assert.rejects(s.configure({ model: 'hub-own/ma-1' }), /另一条线路.*新建会话/);
  assert.equal(calls.length, 0);
  assert.equal(s.configuring, false);
});

test('Qwen 卡片下拉只列会话所在线路的模型', () => {
  const options = [
    { id: 'hub-company/glm-5.2' }, { id: 'hub-company/qwen3.8-27b' }, { id: 'hub-own/ma-1' }, { id: 'hub-deepseek/deepseek-v4-flash' },
  ];
  const list = cards.optionsForSession(options, { kind: 'qwen', currentModel: { id: 'hub-company/glm-5.2' } });
  assert.deepEqual(list.map(o => o.id), ['hub-company/glm-5.2', 'hub-company/qwen3.8-27b']);
  // 别的会话不受影响
  assert.equal(cards.optionsForSession(options, { kind: 'codex' }).length, 4);
});

test('审查 P1-2：旧式 availableModels 协议 A→B→A 两次都真下发', async () => {
  const { s, calls } = qwen({ shape: 'models' });
  await s.configure({ model: 'hub-company/qwen3.8-27b' });
  await s.configure({ model: 'hub-company/glm-5.2' });
  assert.deepEqual(calls.map(c => c[1].modelId), ['qwen3.8-27b', 'glm-5.2']);
  assert.equal(s.shownModel(), 'hub-company/glm-5.2');
  assert.equal(s.currentModel, 'glm-5.2', '内部（图片能力、fork）仍用 qwen 认的裸名');
});

test('审查 P1-1：切成后重连用的启动模型同步成新模型', async () => {
  const { s } = qwen({ shape: 'config' });
  await s.configure({ model: 'hub-company/qwen3.8-27b' });
  assert.equal(s.options.model, 'qwen3.8-27b');
  assert.equal(s.options.hubModel, 'hub-company/qwen3.8-27b');
  // 重连时 _start 按 options.model 走 configure(starting)：仍是新模型、线路不丢
  await s.configure({ model: s.options.model }, true);
  assert.equal(s.options.hubModel, 'hub-company/qwen3.8-27b');
});

test('审查 P2：currentModel 被裸名覆盖时按 fixedModel 认线路；只有静态裸名清单时不过滤成空', () => {
  const options = [{ id: 'hub-company/glm-5.2' }, { id: 'hub-own/ma-1' }];
  assert.deepEqual(cards.optionsForSession(options, { kind: 'qwen-resume', currentModel: { id: 'glm-5.2' }, fixedModel: 'hub-company/glm-5.2' }).map(o => o.id), ['hub-company/glm-5.2']);
  const fallback = [{ id: 'glm-5.2' }, { id: 'qwen3.8-27b' }];
  assert.equal(cards.optionsForSession(fallback, { kind: 'qwen', fixedModel: 'hub-company/glm-5.2' }).length, 2);
});

test('Antigravity P1-1：启动按裸名配置后对外报带前缀的 id；只切思考档也不把会话模型写成裸名', async () => {
  const { s } = qwen({ shape: 'config' });
  const bound = [];
  s.emit = (name, payload) => { if (name === 'bound') bound.push(payload.model); };
  const started = await s.configure({ model: s.options.model }, true);
  assert.equal(started.modelId, 'hub-company/glm-5.2');
  assert.deepEqual(bound, ['hub-company/glm-5.2']);
  s.configOptions.push({ id: 'reasoning_effort', category: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] });
  s.client.request = async (_m, params) => ({ configOptions: s.configOptions.map(o => o.id === params.configId ? { ...o, currentValue: params.value } : o) });
  const effort = await s.configure({ effort: 'high' });
  assert.equal(effort.modelId, 'hub-company/glm-5.2');
});

test('Antigravity P2：空模型名「hub-company/」不当成功；清单只有别的线路时下拉给空而不是别的线路', async () => {
  const { s, calls } = qwen({ shape: 'config' });
  await assert.rejects(s.configure({ model: 'hub-company/' }), /有效模型/);
  assert.equal(calls.length, 0);
  assert.deepEqual(cards.optionsForSession([{ id: 'hub-own/ma-1' }], { kind: 'qwen', fixedModel: 'hub-company/glm-5.2' }), []);
});

test('Codex 第 2 轮 P1：模型名自身带斜杠（如网关的 Qwen/Qwen3-Coder）时对外仍带线路前缀', async () => {
  const { s } = qwen({ shape: 'config' });
  s.options.hubModel = 'hub-company/Qwen/Qwen3-Coder';
  s.options.model = 'Qwen/Qwen3-Coder';
  s.configOptions[0].options.push({ value: 'Qwen/Qwen3-Coder(openai)', name: 'Qwen/Qwen3-Coder' });
  const started = await s.configure({ model: s.options.model }, true);
  assert.equal(started.modelId, 'hub-company/Qwen/Qwen3-Coder');
  const back = await s.configure({ model: 'hub-company/glm-5.2' });
  assert.equal(back.modelId, 'hub-company/glm-5.2');
  const again = await s.configure({ model: 'hub-company/Qwen/Qwen3-Coder' });
  assert.equal(again.modelId, 'hub-company/Qwen/Qwen3-Coder');
  assert.equal(s.currentModel, 'Qwen/Qwen3-Coder');
});
