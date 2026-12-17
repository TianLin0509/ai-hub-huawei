'use strict';
// 2026-12-17 回归：终端（PTY）CodeAgent 会话的模型下拉列着 serve 清单里的 qwen / kimi（公司 CodeAgent 内置 w3 组就带 qwen3.8-27b），
// 点了却被「别的 CLI 模型」归一改成默认模型，报「模型名不能用：qwen3.8-27b」。下拉里列着的要能切；没列着的别的 CLI 名照旧拒。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  if (name === 'node-pty') return { spawn() { throw Error('No real CLI in model observation tests'); } };
  return originalLoad.call(this, name, ...args);
};
const { SessionManager } = require('../core/session-manager');
Module._load = originalLoad;

const DS = 'DeepSeek-V4.1-Flash-1017', GLM = 'GLM-5.3-WX-Auto';
const MENU = '\x1b[2J  Select model  ✕\r\n  ❯ 1. DeepSeek-V4.1-Flash-1017 default ✓\r\n    2. GLM-5.3-WX-Auto\r\n';
const ECHO = id => `\x1b[2K  ⎿  Set model to \x1b[1m${id}\x1b[22m\r\n`;

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-terminal-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function json(file, data) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); }
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(t, { serveModels = [DS, GLM], providers = null } = {}) {
  const dir = temp(t), cfg = path.join(dir, 'personal'), sid = 'terminal-switch';
  json(path.join(cfg, 'settings.json'), { model: DS, ...(providers ? { enterprise: { providers } } : {}) });
  require('../core/codeagent-model-probe').writeProbed(require('../core/codeagent-pool').personalModelsFile(dir), { models: serveModels, defaultModel: DS, source: 'serve' });
  const file = path.join(dir, 'codeagent-launch', sid + '.json');
  json(file, { model: DS });
  const vars = { CLAUDE_HUB_DATA_DIR: dir, AI_HUB_CODEAGENT_CONFIG_DIR: cfg, AI_HUB_CODEAGENT_SERVE: '1' };
  const previous = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]])); Object.assign(process.env, vars);
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const current = { id: sid, kind: 'codeagent', agentRuntime: 'pty', status: 'idle', codeagentConfigDir: cfg, fixedModel: DS, currentModel: { id: DS, displayName: DS } };
  const manager = Object.assign(new EventEmitter(), {
    sessions: new Map([[sid, { info: current, codeagentSettingsActive: true }]]),
    getSession: () => ({ ...current }), getAllSessions: () => [current], codeagentPoolActiveCounts: () => ({}),
    updateSessionMeta: (_sid, patch) => Object.assign(current, patch), writeToSession() {},
  });
  return { dir, cfg, sid, file, current, manager };
}
function register(manager, picker = null) {
  const ipcFile = path.join(__dirname, '..', 'main/ipc/session-handlers.js'), localRequire = createRequire(ipcFile);
  const context = vm.createContext({ module: { exports: {} }, console, process, Buffer, setTimeout, clearTimeout, setImmediate,
    require: name => picker && name === '../../core/codeagent-model-picker' ? picker : localRequire(name) });
  vm.runInContext(fs.readFileSync(ipcFile, 'utf8'), context);
  const handlers = new Map(), events = new Map();
  context.module.exports.registerSessionIpc({ handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => events.set(name, fn) }, { sessionManager: manager, sendToRenderer() {} });
  handlers.type = (sessionId, data) => events.get('terminal-input')(null, { sessionId, data });
  return handlers;
}

const QWEN = 'qwen3.8-27b';
function stubPicker() {
  const calls = [];
  const real = require('../core/codeagent-model-picker');
  return { calls, picker: { ...real, pickModel: async args => { calls.push(args.modelId); return { ok: true, mode: 'session', confirmed: true }; } } };
}

test('终端 CodeAgent：下拉里列着的 qwen 能切，交给菜单选的就是它', async t => {
  const f = fixture(t, { serveModels: [DS, GLM, QWEN] });
  const { calls, picker } = stubPicker();
  const handlers = register(f.manager, picker);
  const menu = await handlers.get('codeagent:session-models')(null, { sessionId: f.sid });
  assert.ok(menu.options.some(o => o.id === QWEN), '前提：下拉里列着 qwen');
  const result = await handlers.get('codeagent:switch-model')(null, { sessionId: f.sid, modelId: QWEN });
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(calls, [QWEN]);
});

test('终端 CodeAgent：下拉里没有的别的 CLI 模型名照旧拒', async t => {
  const f = fixture(t, { serveModels: [DS, GLM, QWEN] });
  const { calls, picker } = stubPicker();
  const handlers = register(f.manager, picker);
  for (const id of ['claude-opus-5-5', 'kimi-k3']) {
    const r = await handlers.get('codeagent:switch-model')(null, { sessionId: f.sid, modelId: id });
    assert.equal(r.ok, false, id);
    assert.match(r.message, /模型名不能用/);
  }
  assert.deepEqual(calls, []);
});

test('审查 P1-3：切到下拉里的 qwen 后核对实际模型按 qwen 原样比，GLM / kimi 回答要报没切成', () => {
  const models = require('../core/codeagent-models');
  const options = [{ id: DS }, { id: GLM }, { id: QWEN }];
  const resolveSwitch = actual => models.resolveObservedSwitch(actual, { options });
  for (const [actual, ok] of [[QWEN, true], ['GLM-5.2-WX-Auto', false], ['kimi-k3', false], ['qwen3.7-max', false]]) {
    const session = { id: 'verbatim-' + actual, kind: 'codeagent', fixedModel: QWEN, currentModel: { id: QWEN } };
    models.expectModelSwitch(session.id, QWEN, { verbatim: true });
    const r = models.observeModel(session, actual, { at: Date.now() + 1000, resolveSwitch, followActual: true });
    if (ok) assert.equal(r?.mismatch ?? null, null, actual);
    else assert.ok(r && r.mismatch, actual + ' 应报没切成');
  }
});
