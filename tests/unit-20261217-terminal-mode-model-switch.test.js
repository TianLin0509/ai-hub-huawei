'use strict';
// 2026-12-17 回归：关掉卡片、用终端方式的会话内切模型。
// pi / opencode：CLI 已经切了，确认环节却报「该模型不属于当前 CLI 的会话模型目录」；
// Codex 终端走公司模型 / 网关：/model 面板里的 GLM、qwen 名字认不出，等满超时；
// Qwen / ZCode 终端：Hub 切不了，以前报「该 Codex 会话尚未接管」，改成直说去终端里 /model。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const Module = require('node:module');
const orig = Module._load;
Module._load = function (n, ...a) { if (n === 'node-pty') return { spawn() { throw Error('no pty'); } }; return orig.call(this, n, ...a); };
const { SessionManager } = require('../core/session-manager');
Module._load = orig;

function register(manager) {
  const ipcFile = path.join(__dirname, '..', 'main/ipc/session-handlers.js'), localRequire = createRequire(ipcFile);
  const ctx = vm.createContext({ module: { exports: {} }, console, process, Buffer, setTimeout, clearTimeout, setImmediate, require: localRequire });
  vm.runInContext(fs.readFileSync(ipcFile, 'utf8'), ctx);
  const h = new Map();
  ctx.module.exports.registerSessionIpc({ handle: (n, f) => h.set(n, f), on() {} }, { sessionManager: manager, sendToRenderer() {} });
  return h;
}
function mgr(info, pty) {
  const sessions = new Map([[info.id, { info, pty }]]);
  return { sessions, getSession: id => sessions.get(id) && { ...sessions.get(id).info },
    getNativeSession: SessionManager.prototype.getNativeSession, getNativeCodex: SessionManager.prototype.getNativeCodex,
    updateSessionMeta: (id, p) => Object.assign(info, p), writeToSession() {} };
}

for (const [kind, model] of [['pi', 'deepseek/deepseek-v4-pro'], ['opencode', 'hub-deepseek/deepseek-v4-pro']]) {
  test(`${kind} 终端：CLI 确认切换后，Hub 确认环节放行（不再报「不属于当前 CLI 的会话模型目录」）`, async () => {
    const info = { id: 's-' + kind, kind, agentRuntime: 'pty', runtimeBackend: null, currentModel: { id: 'old' } };
    // 真实 PiCliSession / OpencodeCliSession 确认后发 bound，session-manager 据此更新 currentModel
    const pty = { isCliProvider: true, async configure({ model: m }) { info.currentModel = { id: m, displayName: m }; return { modelId: m, displayName: m, appliesOn: 'next-turn' }; } };
    const h = register(mgr(info, pty));
    const c = await h.get('codex:native-action')(null, { sessionId: info.id, action: 'configure', model });
    assert.equal(c.ok, true);
    const f = await h.get('confirm-session-model-switch')(null, { sessionId: info.id, modelId: model, displayName: model });
    assert.equal(f.ok, true, f.message);
    assert.equal(f.model.id, model, '返回本次切到的模型，不是旧的 currentModel');
    // 没切过的模型仍不放行；残留的旧 fixedModel 也不能替代 CLI 确认（Antigravity P1-3B）
    info.fixedModel = 'stale/model';
    assert.equal((await h.get('confirm-session-model-switch')(null, { sessionId: info.id, modelId: 'stale/model' })).ok, false);
    const bad = await h.get('confirm-session-model-switch')(null, { sessionId: info.id, modelId: 'other/model' });
    assert.equal(bad.ok, false);
  });
}

test('Codex 终端走公司模型 / 网关：/model 面板按本会话下拉清单认出 GLM、qwen', () => {
  const { parseCodexModelPicker } = require('../renderer/model-ui');
  const screen = 'Select Model and Effort\n› 1. GLM-5.2-WX (current)  Company model via local proxy\n  2. deepseek-v4.1-flash-1017  Company model\n';
  assert.equal(parseCodexModelPicker(screen, undefined), null, '前提：只按官方名正则认不出');
  assert.deepEqual(parseCodexModelPicker(screen, ['GLM-5.2-WX', 'deepseek-v4.1-flash-1017']).entries.map(e => e.value), ['GLM-5.2-WX', 'deepseek-v4.1-flash-1017']);
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/model-ui.js'), 'utf8');
  assert.match(src, /\['proxy', 'api'\]\.includes\(session\.companyRoute\) \? \[\.\.\.new Set\(\[\.\.\.sessionModelOptions\(session\)/, '公司线路把下拉清单交给面板解析');
});

test('Qwen / ZCode 终端方式：切换前直说去终端 /model，不发 configure', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/model-ui.js'), 'utf8');
  assert.match(src, /终端方式的会话请在终端里输入 \/model 切换模型/);
  assert.ok(src.indexOf('终端方式的会话请在终端里输入') < src.indexOf("const switched = strategy === 'acp-native'"));
});

test('Codex 审查 P1：当前模型不在下拉展示清单里时，方向键从面板真实光标行数起', () => {
  const { parseCodexModelPicker } = require('../renderer/model-ui');
  const screen = 'Select Model and Effort\n› 1. GLM-5.2-WX (current)  API gateway model\n  2. qwen3.8-max  API gateway model\n';
  const picker = parseCodexModelPicker(screen, ['qwen3.8-max']);
  assert.equal(picker.cursor.number, 1, '真实光标在第 1 行（GLM，未展示）');
  assert.equal(picker.highlighted.number, 2, '前提：highlighted 回退到第一个认出的行');
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer/model-ui.js'), 'utf8');
  assert.match(src, /pickerNavigationInput\(\(modelStep\.value\.cursor \|\| modelStep\.value\.highlighted\)\.number, target\.number\)/);
  assert.match(src, /pending\.codexKnownIds \|\| sessions\.get\(sessionId\)/, '失败清理按同一份清单认面板');
  assert.match(src, /sessionModelOptions\(session\)\.map\(model => model\.id\), option\.id\]/, '只切思考档、目录没加载时也认得当前模型（Antigravity P1-1B）');
});
