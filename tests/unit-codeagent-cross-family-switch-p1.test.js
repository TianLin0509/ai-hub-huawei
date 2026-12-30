'use strict';
// Issue #678（2026-12-08，v5.6.265）：「会话的后台已经改成了 GLM5.3，但是前台的卡片里面还是呈现的 DeepSeek4.1」。
// 后台终端里 /model 跨家族换模型（DeepSeek → GLM），回答记录里是后端名；同家族换代 11-19 已修（unit-codeagent-backend-model-switch），
// 跨家族走「切换没有生效」分支：固定了模型的会话卡片不改、状态行反写「实际仍是…」。
// 期望：Hub 没发起切换（没有待核对的选择）时，跨家族也按「用户在后台换了模型」处理——卡片跟实际走，不报没生效。
const test = require('node:test');
const assert = require('node:assert/strict');
const models = require('../core/codeagent-models');

// 已由 DeepSeek 答过一轮（codeagentActualModel），之后后台终端里换到 GLM。
const typed = model => ({ at: Date.now() - 1000, model }); // 会话记录里写着用户在终端里换成了它（12-24 起没有这个依据不改所选）
const session = () => ({ id: 'x678-' + Math.random().toString(36).slice(2), kind: 'codeagent', fixedModel: 'DeepSeek-V4.1', currentModel: { id: 'DeepSeek-V4.1' }, codeagentActualModel: 'maas-DeepSeek-V4.1' });

test('#678：后台跨家族换到 GLM，对不回清单：所选不动，保留底层 actualModel 记录且不展示「实际在用」，不报没生效', () => {
  const s = session();
  const r = models.observeModel(s, 'maas-glm-5-3-260814', { at: Date.now(), followActual: true, terminalChoice: { ...typed(''), label: 'GLM-5.3' }, resolveSwitch: () => '' });
  assert.deepEqual([r.fields.currentModel, r.fields.fixedModel, r.mismatch], [undefined, undefined, null]);
  assert.equal(r.fields.actualModel?.id, 'maas-glm-5-3-260814');
  assert.equal(require('../core/session-actual-model').actualModelStatus({ ...s, ...r.fields }), '');
});

test('#678：对得回清单（GLM-5.3-WX）时卡片与固定模型都换成清单里的那一项', () => {
  const s = session();
  const r = models.observeModel(s, 'maas-glm-5-3-260814', { at: Date.now(), followActual: true, terminalChoice: typed('GLM-5.3-WX'), resolveSwitch: () => 'GLM-5.3-WX' });
  assert.equal(r.fields.currentModel?.id, 'GLM-5.3-WX');
  assert.equal(r.fields.fixedModel, 'GLM-5.3-WX');
  assert.equal(r.mismatch, null);
});

test('Hub 发起的切换没生效（要的 GLM，答的 DeepSeek）仍报没生效', () => {
  const s = { ...session(), fixedModel: 'GLM-5.3-WX', currentModel: { id: 'GLM-5.3-WX' } };
  models.expectModelSwitch(s.id, 'GLM-5.3-WX');
  const r = models.observeModel(s, 'maas-DeepSeek-V4.1', { at: Date.now() + 10, followActual: true, resolveSwitch: () => '' });
  assert.ok(r.mismatch, '要的和答的不一样时照实报');
});

// 审查 e007c714 P1-1：首轮就偏离（CLI 因没权限 / 下线静默退回）不是用户换的，照旧报没生效、不改固定模型。
// （对得回清单时跟随清单项是 11-29 起的既有设计，见 unit-codeagent-terminal-model-switch / unit-codeagent-resume-model，本轮不改。）
test('首轮回答就是别家模型（对不回清单）：另写实际作答的模型，保留没生效提示、不改所选', () => {
  const s = { ...session(), codeagentActualModel: '' };
  const r = models.observeModel(s, 'maas-glm-5-3-260814', { at: Date.now(), followActual: true, resolveSwitch: () => '' });
  assert.equal(r.fields.currentModel, undefined, '所选不变');
  assert.equal(r.fields.actualModel.id, 'maas-glm-5-3-260814', '旁边照实写实际作答的');
  assert.ok(r.mismatch, '首轮偏离要提示');
  assert.equal(r.fields.fixedModel, undefined);
});

test('Hub 改设置的切换还没核对（modelSwitchUnverified）时不当成用户后台换', () => {
  const s = { ...session(), modelSwitchUnverified: { model: 'DeepSeek-V4.1' } };
  const r = models.observeModel(s, 'maas-glm-5-3-260814', { at: Date.now(), followActual: true, resolveSwitch: () => '' });
  assert.ok(r.mismatch);
  assert.equal(r.fields.fixedModel, undefined);
});

test('审查 P2-1：换走又换回原固定模型，旧的换代记录清掉', () => {
  const s = { ...session(), currentModel: { id: 'maas-glm-5-3-260814' }, codeagentActualModel: 'maas-glm-5-3-260814',
    codeagentBackendSwitch: { from: 'DeepSeek-V4.1', actual: 'maas-glm-5-3-260814', at: Date.now() - 1000 } };
  const r = models.observeModel(s, 'DeepSeek-V4.1', { at: Date.now(), followActual: true, resolveSwitch: () => 'DeepSeek-V4.1' });
  assert.equal(r.fields.codeagentBackendSwitch, null);
});
