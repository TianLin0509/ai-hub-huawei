'use strict';
// 2026-12-30：打开启动中心或刚切换工具就点「启动」，模型和线路设置还没读完。
// 必须先读完、补齐选择，再校验登录、保存来源，最后建会话；读不到就停下说明，不带着公司模型名走本机线路。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mountWorkspaceController } = require('./helpers/workspace-controller-headless');
const { assertLaunchConfigured } = require('../core/company-api-config');
const delay = ms => new Promise(r => setTimeout(r, ms));
const GLM = [{ id: 'GLM-5.2-WX', label: 'GLM-5.2-WX' }];

function mount(t, { proxy = { state: 'running', port: 1 }, read, provider = {} } = {}) {
  const order = [], saved = { dshBackend: 'local', claudeBackend: 'local', codexBackend: 'local' };
  const KEY = { 'deepseek-acp': 'dshBackend', claude: 'claudeBackend', codex: 'codexBackend' };
  const providers = () => Object.fromEntries(Object.entries(KEY).map(([kind, key]) => [kind,
    { backend: saved[key], companyDefault: true, companyModels: GLM, models: GLM, gatewayModels: [], ...provider }]));
  const env = mountWorkspaceController({ ipcHandlers: {
    'get-hub-config': async () => { await delay(30); return { defaultModels: {} }; },
    'company-api:get': read || (async () => { await delay(25); order.push('read'); return { ok: true, proxy, providers: providers() }; }),
    'company-api:save': async req => { order.push('save'); saved[KEY[req.kind]] = req.backend; return { ok: true }; },
    'codeagent:available': async () => ({ installed: true }),
  } });
  t.after(env.cleanup);
  env.window.WorkspaceControllerContext.createSessionRecord = undefined;
  const invoke = env.ipcRenderer.invoke;
  env.ipcRenderer.invoke = async (channel, payload) => {
    if (channel !== 'create-session') return invoke(channel, payload);
    order.push('create'); assertLaunchConfigured(payload.kind, saved);
    return { id: 's1', ...payload };
  };
  return { ...env, order, saved, error: () => env.document.getElementById('new-session-error').textContent };
}

for (const [panel, kind, key] of [['deepseek', 'deepseek-acp', 'dshBackend'], ['claude', 'claude', 'claudeBackend'], ['codex', 'codex', 'codexBackend']]) {
  test(`${kind}：打开启动中心立即点启动，先保存公司线路再建会话`, async t => {
    const env = mount(t);
    env.wc.openNewSessionModal({ kind: panel });
    await delay(5);
    const created = await env.wc.submitNewSession();
    assert.ok(created, env.error());
    assert.equal(env.saved[key], 'proxy');
    assert.equal(created.opts?.model, 'GLM-5.2-WX');
    assert.ok(env.order.indexOf('read') < env.order.indexOf('save') && env.order.indexOf('save') < env.order.indexOf('create'), env.order.join(' → '));
  });
}

test('切换工具后立即点启动：用新工具自己的线路', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'claude' });
  await delay(80);
  env.document.querySelector('.new-session-option[data-kind="codex"]').click();
  const created = await env.wc.submitNewSession();
  assert.ok(created, env.error());
  assert.deepEqual([created.kind, env.saved.codexBackend, env.saved.claudeBackend], ['codex', 'proxy', 'local']);
});

test('线路设置读取失败：不建会话，说明原因，按钮恢复可点', async t => {
  const env = mount(t, { read: async () => ({ ok: false }) });
  env.wc.openNewSessionModal({ kind: 'claude' });
  await delay(5);
  assert.equal(await env.wc.submitNewSession(), null);
  assert.deepEqual(env.order, []);
  assert.match(env.error(), /没读到模型和线路设置，请稍后重试/);
  assert.equal(env.wc.isBusy?.() || false, false);
});

test('点下立刻显示进度，连点只建一次', async t => {
  const env = mount(t);
  env.wc.openNewSessionModal({ kind: 'claude' });
  await delay(5);
  const first = env.wc.submitNewSession();
  const again = env.wc.submitNewSession();
  assert.match(env.document.getElementById('new-session-submit').textContent, /读取模型/);
  assert.equal(await again, null);
  assert.ok(await first);
  assert.equal(env.order.filter(x => x === 'create').length, 1);
});
