'use strict';
// 推理选择框只在推理档真能进模型请求的线路上显示（2026-12-06 逐后端核对）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { composerThinkingChip, effortIgnoredReason } = require('../core/session-status-summary');

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

test('同名模型按会话线路选档，历史无效档只提示、不替用户改配置', () => {
  const options = { supportedEfforts: CLAUDE_EFFORTS };
  const levels = ['low', 'medium', 'high'];
  for (const kind of ['codex', 'codex-resume', 'claude', 'claude-resume']) {
    const session = { kind, companyRoute: 'proxy', effort: 'xhigh', currentModel: { id: 'deepseek-v4.1-flash-1214' },
      runtimeBackend: kind.startsWith('claude') ? 'claude-stream-json' : 'codex-app-server' };
    const company = composerThinkingChip(session, options);
    assert.deepEqual(company.options, levels);
    assert.equal(company.label, '重新选择');
    assert.equal(session.effort, 'xhigh');
    assert.equal(composerThinkingChip({ ...session, effort: null }, options).label, '模型默认');
    for (const route of ['local', 'api']) {
      const other = composerThinkingChip({ ...session, companyRoute: route,
        codexSessionsRoot: 'C:\\old\\codex-company-proxy\\sessions' }, options);
      assert.deepEqual(other.options, CLAUDE_EFFORTS);
      assert.equal(other.label, 'xhigh');
    }
    assert.deepEqual(composerThinkingChip(session, options), company);
  }
});

test('Claude 卡片和终端都在实际改档前拒绝公司线路不支持的档位', async () => {
  const handlers = new Map();
  const session = { id: 'ce', kind: 'claude', status: 'idle', effort: 'medium', companyRoute: 'proxy', agentRuntime:'pty' };
  const calls = [];
  const sessionManager = {
    getSession: () => session,
    getNativeClaude: () => ({ setEffort: async effort => { calls.push(effort); return { effort }; } }),
    updateSessionMeta: (_id, fields) => Object.assign(session, fields),
  };
  require('../main/ipc/prompt-submit-handlers').registerPromptSubmitIpc({
    handle: (name, fn) => handlers.set(name, fn), on() {},
  }, { sessionManager });
  const set = (target, effort) => handlers.get(target + ':set-effort')(null, { sessionId:session.id, effort });
  for (const target of ['claude-pty', 'claude-native']) {
    const r = await set(target, 'max');
    assert.equal(r.ok, false);
    assert.match(r.message || r.error, /低.*中.*高/);
  }
  assert.equal(session.effort, 'medium');
  const { companyEffortError } = require('../core/api-source-route');
  assert.equal(companyEffortError(session, ' HIGH '), '');
  assert.match(companyEffortError({ ...session, kind: ' Claude-Resume ' }, ' XHIGH '), /低.*中.*高/);
  assert.deepEqual(calls, []);
  assert.equal((await set('claude-native', 'high')).ok, true);
  session.companyUpstream = 'gateway';
  assert.equal((await set('claude-native', 'max')).ok, true);
  assert.deepEqual(calls, ['high', 'max']);
});

for (const kind of ['claude', 'claude-resume']) test(kind + ' 卡片的 /effort 与菜单共用公司线路限制，合法档与个人来源不受影响', async t => {
  const session = { id: 'card-effort', kind, effort: 'medium', status: 'idle', companyRoute: 'proxy', runtimeBackend: 'claude-stream-json' };
  const sent = [], noted = [], finished = [];
  const native = { noteEffort: v => noted.push(v) };
  const sessionManager = {
    getSession: () => session, getNativeClaude: () => native,
    isChannelManaged: () => true, getChannelController: () => ({ getState: () => null }),
    updateSessionMeta: (_id, patch) => Object.assign(session, patch),
  };
  const watcher = require('../core/group-chat-watcher');
  t.mock.method(watcher, 'sendToPty', async (_id, text, _kind, options) => {
    sent.push(text);
    const level = text.trim().toLowerCase().split(/\s+/)[1];
    return { ok: true, commandOutput: options.literal ? '' : 'Set effort level to ' + level };
  });
  const { registerPromptSubmitIpc, syncNativeEffortFromCommand } = require('../main/ipc/prompt-submit-handlers');
  const ipc = registerPromptSubmitIpc({ handle() {}, on() {} }, {
    sessionManager, commandTranscriptStore: { begin: () => ({}), finish: (_sid, _id, result) => finished.push(result) },
  });
  t.after(() => ipc.dispose());
  const send = (text, extra) => ipc.submitPrompt({}, { sessionId: session.id, text, ...extra });
  for (const text of ['/effort max', ' /EFFORT   xHigh  ']) {
    const x = await send(text);
    assert.equal(x.ok, false, text);
    assert.equal(x.notSent, true);
    assert.match(x.message, /低.*中.*高/);
    assert.equal(session.effort, 'medium');
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(noted, []);
  assert.ok(finished.every(x => x.ok === false));
  assert.equal((await send('/effort high')).ok, true);
  assert.equal(session.effort, 'high');
  assert.equal((await send('/effort max', { literal: true })).ok, true);
  assert.equal(session.effort, 'high');
  session.companyRoute = 'local';
  assert.equal((await send('/effort max')).ok, true);
  assert.equal(session.effort, 'max');
  assert.deepEqual(noted, ['high', 'max']);
  assert.deepEqual(sent, ['/effort high', '/effort max', '/effort max']);
  session.companyRoute = 'proxy';
  const late = syncNativeEffortFromCommand({ session, sessionManager, sendToRenderer() {}, text: '/effort xhigh',
    result: { ok: true, commandOutput: 'Set effort level to xhigh' } });
  assert.equal(late, null);
  assert.deepEqual(noted, ['high', 'max']);
});

test('Codex 走公司模型：显示 low / medium / high 三档（R1 代理透传）；走部门 API 网关转 chat 接口仍不显示', () => {
  for (const session of [
    { kind: 'codex', effort: 'low', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } },
    { kind: 'codex-resume', effort: 'low', codexSessionsRoot: 'C:\\x\\codex-company-proxy\\sessions', currentModel: { id: 'glm-5.3' } },
  ]) {
    const chip = composerThinkingChip(session, { supportedEfforts: ['low', 'medium', 'high', 'xhigh'] });
    assert.equal(chip.visible, true);
    assert.equal(chip.interactive, true);
    assert.deepEqual(chip.options, ['low', 'medium', 'high']);
  }
  for (const gwSession of [
    { kind: 'codex', effort: 'low', companyRoute: 'proxy', companyUpstream: 'gateway', currentModel: { id: 'glm-5.3' } },
    { kind: 'codex-resume', effort: 'low', codexSessionsRoot: 'C:\\x\\codex-api-gateway\\sessions', currentModel: { id: 'glm-5.3' } },
  ]) {
    const chip = composerThinkingChip(gwSession, { supportedEfforts: ['low', 'medium', 'high'] });
    assert.equal(chip.visible, false);
    assert.match(chip.ignoredReason, /chat 接口/);
  }
  const adapters = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/adapters.mjs'), 'utf8');
  assert.match(adapters, /clean\.reasoning=\{effort\}/);
});

test('Codex 订阅照常显示并可点', () => {
  const chip = composerThinkingChip({ kind: 'codex', effort: 'high', currentModel: { id: 'gpt-5.5' } }, { supportedEfforts: ['low', 'high'] });
  assert.equal(chip.visible, true);
  assert.equal(chip.interactive, true);
});

test('Claude Code 走网关：支持 anthropic 直通的模型显示，转 chat 接口的模型不显示', () => {
  const base = { kind: 'claude', effort: 'high', companyRoute: 'proxy', companyUpstream: 'gateway', runtimeBackend: 'claude-stream-json' };
  const native = { gatewayNativeModels: ['glm-5.3-flash'], supportedEfforts: CLAUDE_EFFORTS };
  assert.equal(composerThinkingChip({ ...base, currentModel: { id: 'glm-5.3-flash' } }, native).visible, true);
  const chat = composerThinkingChip({ ...base, currentModel: { id: 'deepseek-v4.1-flash-1017' } }, native);
  assert.equal(chat.visible, false);
  assert.match(chat.ignoredReason, /chat 接口/);
  const gw = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/gateway-provider.mjs'), 'utf8');
  assert.match(gw, /STRIP_FIELDS = new Set\(\['thinking', 'reasoning_effort'\]\)/);
});

test('Claude Code 订阅、公司模型（非网关）照常显示', () => {
  const opts = { supportedEfforts: CLAUDE_EFFORTS };
  assert.equal(composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json' }, opts).visible, true);
  assert.equal(composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } }, opts).visible, true);
});

test('DSH 走部门 API 网关不显示；公司线路照常', () => {
  assert.match(effortIgnoredReason({ kind: 'deepseek-acp', companyRoute: 'proxy', companyUpstream: 'gateway' }), /DSH/);
  assert.equal(effortIgnoredReason({ kind: 'deepseek-acp', companyRoute: 'proxy' }), '');
});

test('Claude Code 走公司模型（非网关）：只给 low / medium / high（代理把其余档按 high）', () => {
  const chip = composerThinkingChip({ kind: 'claude', effort: 'high', runtimeBackend: 'claude-stream-json', companyRoute: 'proxy', currentModel: { id: 'glm-5.3' } },
    { supportedEfforts: [...CLAUDE_EFFORTS, 'auto'] });
  assert.deepEqual(chip.options, ['low', 'medium', 'high']);
  const adapters = fs.readFileSync(path.join(__dirname, '..', 'core/company-proxy/adapters.mjs'), 'utf8');
  assert.match(adapters, /return v==='low'\|\|v==='medium'\?v:'high'/);
});

test('Claude Code 用 Haiku：不显示（Claude Code 不给 Haiku 发推理档）', () => {
  const chip = composerThinkingChip({ kind: 'claude', effort: 'max', runtimeBackend: 'claude-stream-json', currentModel: { id: 'claude-haiku-4-5' } }, { supportedEfforts: CLAUDE_EFFORTS });
  assert.equal(chip.visible, false);
  assert.match(chip.ignoredReason, /Haiku/);
});
