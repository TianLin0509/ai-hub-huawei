'use strict';
// 2026-12-30：Qwen Code 的默认模型不是清单第一项时，界面、提交、恢复默认都要用配置的那个。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mountWorkspaceController } = require('./helpers/workspace-controller-headless');
const delay = ms => new Promise(r => setTimeout(r, ms));
const FIRST = 'hub-gateway/DeepSeek-V3', WANT = 'hub-gateway/DeepSeek-V3.2-Thinking';

function mount(t, { defaults = {}, slow = 0 } = {}) {
  const env = mountWorkspaceController({ ipcHandlers: {
    'get-hub-config': async () => ({ defaultModels: defaults }),
    'qwen:status': async () => { await delay(slow); return { installed: true, defaultModel: WANT, models: [{ id: FIRST, label: 'V3' }, { id: WANT, label: 'V3.2' }] }; },
    'create-session': async payload => ({ id: 's1', ...payload }),
  } });
  t.after(env.cleanup);
  return { ...env, pickQwen: () => env.document.querySelector('.new-session-option[data-kind="qwen"]').click() };
}

test('界面、提交、恢复默认都用配置的默认模型', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(40);
  env.pickQwen(); await delay(40);
  assert.equal(env.wc.launchSnapshot().model, WANT);
  assert.equal(env.wc.factoryLaunchRecord('qwen').model, WANT);
  assert.equal((await env.wc.submitNewSession()).opts.model, WANT);
});

test('切过去立即点启动，清单晚到也用配置的默认模型', async t => {
  const env = mount(t, { slow: 30 });
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(40);
  env.pickQwen();
  assert.equal((await env.wc.submitNewSession()).opts.model, WANT);
});

test('用户点选过别的模型：按点选的启动', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(40);
  env.pickQwen(); await delay(40);
  const select = env.document.getElementById('new-session-model');
  select.value = FIRST; select.dispatchEvent({ type: 'change' });
  assert.equal(env.wc.launchSnapshot().model, FIRST);
  assert.equal((await env.wc.submitNewSession()).opts.model, FIRST);
});

test('用户给 Qwen Code 单独设过默认模型：以用户设的为准', async t => {
  const env = mount(t, { defaults: { qwen: FIRST } });
  env.wc.openNewSessionModal({ kind: 'claude' }); await delay(40);
  env.pickQwen(); await delay(40);
  assert.equal(env.wc.launchSnapshot().model, FIRST);
  assert.equal((await env.wc.submitNewSession()).opts.model, FIRST);
});
