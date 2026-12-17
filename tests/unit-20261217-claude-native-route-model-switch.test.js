'use strict';
// 2026-12-17 回归：卡片（Claude stream-json 原生）会话走公司版线路时，模型下拉列的是线路模型表
// （API 网关的 glm / qwen、自有接口、本机 CLI 配置），点了却被 claude-native:set-model 按「只认 claude-* 名字」拒掉，
// 弹「无法为当前 Claude 会话选择该模型」。终端（PTY）路径早已认线路模型表（R49），两边口径必须一致。
// 撤掉 core/session-route-models.js 的接线，这里的用例会失败。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerPromptSubmitIpc } = require('../main/ipc/prompt-submit-handlers');

function setup(t, sessions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-route-switch-'));
  const previous = process.env.CLAUDE_HUB_DATA_DIR;
  process.env.CLAUDE_HUB_DATA_DIR = root;
  const proxy = require('../core/company-model-proxy');
  const realShown = proxy.gatewayShownIds;
  // 网关会话：部门 key 下列给用户的模型（用户截图里的四个）。
  proxy.gatewayShownIds = () => ['deepseek-v4.1-flash', 'glm-5.3-flash', 'qwen3.8-flash-next', 'qwen4-35b-a3b'];
  t.after(() => {
    proxy.gatewayShownIds = realShown;
    if (previous === undefined) delete process.env.CLAUDE_HUB_DATA_DIR; else process.env.CLAUDE_HUB_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  require('../core/hub-config').clearConfigCache?.();
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ providers: { claude: { backend: 'proxy', upstream: 'gateway', model: 'deepseek-v4.1-flash',
    own_api: { base_url: 'http://own.example/v1', api_key: '', model: 'ma-1', model_list: ['ma-1', 'ma-2'] } } } }));
  const calls = [];
  const native = { setModel: async id => { calls.push(id); } };
  const ipc = new Map();
  registerPromptSubmitIpc({ handle: (key, fn) => ipc.set(key, fn) }, { sessionManager: {
    isChannelManaged: () => false,
    getNativeClaude: id => (sessions.has(id) ? native : null),
    getSession: id => sessions.get(id),
    updateSessionMeta: (id, fields) => Object.assign(sessions.get(id), fields),
    on() {},
  } });
  return { root, calls, setModel: request => ipc.get('claude-native:set-model')({}, request) };
}

test('卡片里的 API 网关会话：点下拉里的 glm / qwen 能切，切后会话元数据记新模型', async t => {
  const sessions = new Map([['gw', { id: 'gw', kind: 'claude', runtimeBackend: 'claude-stream-json', companyRoute: 'proxy', companyUpstream: 'gateway',
    currentModel: { id: 'deepseek-v4.1-flash' } }]]);
  const { calls, setModel } = setup(t, sessions);
  const r = await setModel({ sessionId: 'gw', modelId: 'glm-5.3-flash' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(calls, ['glm-5.3-flash'], '引擎收到 set_model');
  assert.equal(sessions.get('gw').currentModel.id, 'glm-5.3-flash');
  assert.equal(sessions.get('gw').fixedModel, 'glm-5.3-flash');
  assert.equal((await setModel({ sessionId: 'gw', modelId: 'qwen4-35b-a3b' })).ok, true);
  // 不在这条线路模型表里的照样拒（包括 Claude 官方名：网关上没有它）。
  const bad = await setModel({ sessionId: 'gw', modelId: 'claude-opus-5-5' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不在这个会话线路的模型表里/);
  assert.equal((await setModel({ sessionId: 'gw', modelId: 'not-a-model' })).ok, false);
  // 校验的值就是下发的值：带空格、数组一律拒，不会把未规范化的值交给引擎（审查第 4 条）。
  assert.equal((await setModel({ sessionId: 'gw', modelId: ' glm-5.3-flash ' })).ok, false);
  assert.equal((await setModel({ sessionId: 'gw', modelId: ['glm-5.3-flash'] })).ok, false);
  assert.deepEqual(calls, ['glm-5.3-flash', 'qwen4-35b-a3b'], '被拒的不下发到引擎');
});

test('卡片里的自有接口 / 本机 CLI 配置会话：认各自的模型表；普通 Claude 会话仍按官方名', async t => {
  const sessions = new Map();
  const { root, calls, setModel } = setup(t, sessions);
  const localHome = path.join(root, 'local-home');
  fs.mkdirSync(localHome);
  fs.writeFileSync(path.join(localHome, 'settings.json'), JSON.stringify({ model: 'local-a', env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'local-b' } }));
  sessions.set('own', { id: 'own', kind: 'claude', runtimeBackend: 'claude-stream-json', companyRoute: 'api' });
  sessions.set('local', { id: 'local', kind: 'claude-resume', runtimeBackend: 'claude-stream-json', companyRoute: 'local', claudeConfigDir: localHome });
  sessions.set('plain', { id: 'plain', kind: 'claude', runtimeBackend: 'claude-stream-json' });
  assert.equal((await setModel({ sessionId: 'own', modelId: 'ma-2' })).ok, true, '自有接口 ma-2');
  assert.equal((await setModel({ sessionId: 'own', modelId: 'glm-5.3-flash' })).ok, false, '网关模型不在自有接口表里');
  assert.equal((await setModel({ sessionId: 'local', modelId: 'local-b' })).ok, true, '本机配置 local-b');
  assert.equal((await setModel({ sessionId: 'plain', modelId: 'opus' })).ok, true, '普通会话 opus');
  assert.equal((await setModel({ sessionId: 'plain', modelId: 'glm-5.3-flash' })).ok, false, '普通会话不认网关名');
  assert.deepEqual(calls, ['ma-2', 'local-b', 'opus']);
  const gone = await setModel({ sessionId: 'missing', modelId: 'opus' });
  assert.equal(gone.ok, false);
});
