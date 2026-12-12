'use strict';
// W2 外壳合格线（2026-12-12）：DSH 卡片中途换模型、审批按钮中文名。
// 依据：322 真包绿区实证——DSH 卡片报了模型配置项（值形如 ["company-proxy","qwen3.8-27b"]），只是 Hub 卡片层直接拒绝；
// 审批面板按钮是 DSH 原样给的英文「Allow once / Reject」。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DshCardSession } = require('../core/dsh-card-session');

const V = m => JSON.stringify(['company-proxy', m]);
function session({ withModelOption = true, current = 'deepseek-v4.1-flash' } = {}) {
  const s = Object.create(DshCardSession.prototype);
  const calls = [];
  const models = ['deepseek-v4.1-flash', 'qwen3.8-27b', 'glm-5.3-flash'];
  let modelOpt = { id: 'model', category: 'model', currentValue: V(current), options: models.map(m => ({ value: V(m), name: m })) };
  let effort = { id: 'reasoning_effort', category: 'thought_level', currentValue: 'low', options: ['low', 'high'].map(v => ({ value: v, name: v })) };
  Object.assign(s, {
    options: { kind: 'deepseek-acp', model: current }, currentModel: current, threadId: 't1', active: false, configuring: false, bootstrapping: false,
    configOptions: withModelOption ? [modelOpt, effort] : [effort],
    client: { request: async (method, params) => {
      calls.push([method, params]);
      if (params.configId === 'model') modelOpt = { ...modelOpt, currentValue: params.value };
      if (params.configId === 'reasoning_effort') effort = { ...effort, currentValue: params.value };
      return { configOptions: [modelOpt, effort] };
    } },
    start: async () => {}, apply() {}, persist() {}, emit() {},
  });
  return { s, calls };
}

test('卡片报了模型配置项：中途换模型按原生配置切，值按模型名匹配到同一线路，恢复时沿用新模型', async () => {
  const { s, calls } = session();
  const r = await s.configure({ model: 'qwen3.8-27b' });
  assert.equal(r.ok, true);
  assert.equal(r.modelId, 'qwen3.8-27b');
  assert.deepEqual(calls, [['session/set_config_option', { sessionId: 't1', configId: 'model', value: V('qwen3.8-27b') }]]);
  assert.equal(s.options.model, 'qwen3.8-27b');
});

test('同名模型在多条线路上：优先当前线路', async () => {
  const { s, calls } = session();
  s.configOptions[0].options.unshift({ value: JSON.stringify(['bailian-tpp', 'qwen3.8-27b']), name: 'qwen3.8-27b' });
  await s.configure({ model: 'qwen3.8-27b' });
  assert.equal(calls[0][1].value, V('qwen3.8-27b'));
});

test('旧版 DSH 没报模型项：仍给去后台终端切换的提示，不发原生请求', async () => {
  const { s, calls } = session({ withModelOption: false });
  await assert.rejects(s.configure({ model: 'qwen3.8-27b' }), /不支持中途切换模型.*后台/);
  assert.equal(calls.length, 0);
});

test('模型没变、只调思考强度：照旧走原生配置', async () => {
  const { s, calls } = session();
  await s.configure({ model: 'deepseek-v4.1-flash', effort: 'high' });
  assert.deepEqual(calls.map(c => c[1].configId), ['reasoning_effort']);
});

test('启动 / 恢复期：DSH 实际模型与要的不同就真同步（共享宿主按别的会话模型起来时不串模型）；相同则不发请求', async () => {
  const a = session({ current: 'glm-5.3-flash' });
  a.s.options.model = 'deepseek-v4.1-flash'; a.s.currentModel = undefined;
  await a.s.configure({ model: 'deepseek-v4.1-flash' }, true);
  assert.deepEqual(a.calls.map(c => c[1].value), [V('deepseek-v4.1-flash')]);
  const b = session();
  await b.s.configure({ model: 'deepseek-v4.1-flash' }, true);
  assert.equal(b.calls.length, 0);
});

test('回合进行中换模型被拦；公司线模型名带 / : ( ) 放行', async () => {
  const a = session(); a.s.active = true;
  await assert.rejects(a.s.configure({ model: 'qwen3.8-27b' }), /当前轮次结束/);
  const b = session();
  b.s.options.relaxedModelNames = true;
  b.s.configOptions[0].options.push({ value: V('Qwen/Qwen3-235B(v2)'), name: 'Qwen/Qwen3-235B(v2)' });
  const r = await b.s.configure({ model: 'Qwen/Qwen3-235B(v2)' });
  assert.equal(r.modelId, 'Qwen/Qwen3-235B(v2)');
});

test('当前线路已知、该线路没有目标模型：不悄悄跨到别的线路', async () => {
  const { s, calls } = session();
  s.configOptions[0].options = [{ value: V('deepseek-v4.1-flash') }, { value: JSON.stringify(['bailian-tpp', 'kimi-k3']) }];
  await assert.rejects(s.configure({ model: 'kimi-k3' }), /未提供配置值/);
  assert.equal(calls.length, 0);
});

test('审批按钮：ACP 原生英文选项名按类型显示中文；本来是中文的、同类型重名的原样；按钮带 data-kind', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/codex-native-controls.js'), 'utf8');
  const start = src.indexOf('const KIND_CN'), end = src.indexOf('for (const option of p.options', start);
  assert.ok(start > 0 && end > start, '找到选项名映射');
  // eslint-disable-next-line no-new-func
  const labelsOf = new Function('p', src.slice(start, end) + '\nreturn (p.options || []).map(optionLabel);');
  assert.deepEqual(labelsOf({ options: [{ kind: 'allow_once', name: 'Allow once' }, { kind: 'allow_always', name: 'Always allow' }, { kind: 'reject_once', name: 'Reject' }] }), ['允许一次', '总是允许', '拒绝']);
  assert.deepEqual(labelsOf({ options: [{ kind: 'allow_once', name: '允许本次' }, { kind: 'custom', name: 'Skip', optionId: 's' }] }), ['允许本次', 'Skip']);
  assert.deepEqual(labelsOf({ options: [{ kind: 'allow_always', name: 'Always (this dir)' }, { kind: 'allow_always', name: 'Always (all)' }] }), ['Always (this dir)', 'Always (all)']);
  assert.match(src, /option\.optionId === primaryId \? 'primary' : '', option\.kind \|\| ''\)/);
});
