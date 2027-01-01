'use strict';
// 2026-12-30：启动中心切到没有模型的工具时，不留上一个工具的模型卡；没配 Key 的 DSH 能看到「用部门 API key」引导卡。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mountWorkspaceController } = require('./helpers/workspace-controller-headless');
const delay = ms => new Promise(r => setTimeout(r, ms));
const empty = { backend: 'local', companyDefault: false, hasKey: false, companyModels: [], models: [], gatewayModels: [] };

function mount(t) {
  const env = mountWorkspaceController({ ipcHandlers: {
    'codeagent:available': async () => ({ installed: false }),
    'company-api:get': async () => ({ ok: true, proxy: { state: 'not-ready' }, providers: { claude: { ...empty, hasKey: true, gatewayModels: [{ id: 'GLM-5', label: 'GLM-5' }] }, 'deepseek-acp': empty } }),
    'qwen:status': async () => ({ installed: true, models: [{ id: '', label: '正在加载公司模型列表…', disabled: true }], companyRoute: { ok: false, pending: true } }),
  } });
  t.after(env.cleanup);
  const $ = id => env.document.getElementById(id);
  return { ...env, wrap: $('new-session-model-cards-wrap'), cards: $('new-session-model-cards'), section: $('new-session-config-section'),
    pick: async kind => { env.document.querySelector(`.new-session-option[data-kind="${kind}"]`).click(); await delay(40); } };
}

test('从 Claude Code 切到没有模型的工具：模型卡收起，切回来照常显示', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(80);
  assert.equal(env.wrap.hidden, false);
  assert.match(env.cards.innerHTML, /沿用本机 CLI 配置/);
  await env.pick('pi');
  assert.equal(env.wrap.hidden, true, 'pi 不显示 Claude Code 的模型卡');
  await env.pick('qwen'); await env.pick('claude');
  assert.equal(env.wrap.hidden, false);
  await env.pick('qwen');
  assert.equal(env.wrap.hidden, true, '清单还没好的 Qwen Code 也不显示');
});

test('没配 Key 的 DSH：直接打开或切过去都显示「用部门 API key」，没有别家的卡', async t => {
  const env = mount(t);
  const check = () => {
    assert.deepEqual([env.wrap.hidden, env.section.hidden], [false, false]);
    assert.match(env.cards.innerHTML, /用部门 API key/);
    assert.doesNotMatch(env.cards.innerHTML, /沿用本机 CLI 配置/);
  };
  env.wc.openNewSessionModal({ kind: 'deepseek' }); await delay(80);
  check();
  await env.pick('claude'); await env.pick('deepseek');
  check();
});

test('DSH 无来源时启动按钮直达连接管理，其他工具不受影响', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'deepseek' }); await delay(100);
  const submit = env.document.getElementById('new-session-submit');
  assert.equal(submit.textContent, '连接管理');
  assert.equal(env.wc.launchSnapshot().dshNeedsConnection, true);
  await env.pick('claude');
  assert.equal(submit.textContent, '创建会话');
});

test('DSH 只在确认没有任何来源时引导', () => {
  const needs = require('../renderer/launch-model-cards').needsDshConnection;
  assert.equal(needs(empty, {}, false), true);
  for (const status of [{ shared: true }, { state: 'running' }, { state: 'starting' }])
    assert.equal(needs(empty, status, false), false);
  for (const available of [true, null]) assert.equal(needs(empty, {}, available), false);
  for (const provider of [{ backend: 'api' }, { own: { backend: 'api' } }, { gatewayModels: [{ id: 'a' }] }, { hasKey: true }])
    assert.equal(needs(provider, {}, false), false);
});
