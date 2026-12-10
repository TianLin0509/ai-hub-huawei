'use strict';
// 会话中切权限档的返工回归（审查 P1/P2）：漏网的受约束用途、旧 IPC 入口、来访显示、参数被丢的假成功、
// null 请求、原型键、远程会话、/plan off、恢复覆盖保护、收起时放回文字自动展开。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sw = require('../core/session-permission-switch');

const claudeCard = { id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', permissionMode: 'default', nativeRuntime: { permissionMode: 'default' } };
const claudePty = { id: 's2', kind: 'claude', agentRuntime: 'pty', permissionMode: 'default', ccSessionId: 'c1' };
const serveCard = { id: 's3', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };

function proxyManager(base) {
  return new Proxy(base, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
}
function sessionHarness(sessions, extra = {}) {
  const handlers = new Map();
  const meta = [];
  const manager = proxyManager({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: id => extra.nativeClaude?.[id] || null,
    getNativeSession: id => extra.native?.[id] || null,
    updateSessionMeta: (id, patch) => { meta.push({ id, patch }); const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false,
    suspendSession: id => { sessions.delete(id); return { ok: true }; },
    on() {}, emit() {},
  });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: () => {}, resumeSession: extra.resumeSession, permissionRestartReady: extra.ready || (async () => true), permissionRestartReadyMs: 50,
  });
  return { invoke: req => handlers.get('session:set-permission-mode')(null, req), meta };
}
function promptHarness(sessions, nativeClaude) {
  const handlers = new Map();
  const sent = [], meta = [];
  const manager = proxyManager({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: id => nativeClaude[id] || null,
    updateSessionMeta: (id, patch) => { meta.push({ id, patch }); const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false, on() {},
  });
  require('../main/ipc/prompt-submit-handlers').registerPromptSubmitIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} },
    { sessionManager: manager, sendToRenderer: (channel, payload) => sent.push({ channel, payload }) });
  return { invoke: req => handlers.get('claude-native:set-permission-mode')(null, req), sent, meta };
}

test('只读同事委托（community-crew-task）、Hub 总控（hub-orchestrator）同样受约束，不能切到 bypass', () => {
  for (const purpose of ['community-crew-task', 'hub-orchestrator']) {
    const s = { kind: 'codeagent', purpose, permissionMode: 'plan', workspaceGuard: true };
    const r = sw.checkRequest(s, 'bypassPermissions');
    assert.equal(r.ok, false, purpose);
    assert.equal(r.error, 'guarded');
    assert.equal(sw.menuFor(s).enabled, false);
  }
});

test('只读来访会话照实显示「只读」（plan），不落回完全放行；全开来访按记录', () => {
  assert.equal(sw.currentMode({ kind: 'codeagent', purpose: 'teammate-visitor', visitorAccess: 'readonly' }), 'plan');
  assert.equal(sw.currentMode({ kind: 'codeagent', purpose: 'teammate-visitor' }), 'plan', '取不到档时按只读');
  assert.equal(sw.menuFor({ kind: 'codeagent', purpose: 'teammate-visitor', visitorAccess: 'readonly' }).currentLabel, '只读');
  assert.equal(sw.currentMode({ kind: 'codeagent', purpose: 'teammate-visitor', visitorAccess: 'full', permissionMode: 'acceptEdits' }), 'acceptEdits');
  const manager = fs.readFileSync(path.join(__dirname, '../core/session-manager.js'), 'utf8');
  assert.match(manager, /visitorReadonly\(opts\) \? \{ permissionMode: require\('\.\/teammates\/visitor-guard'\)\.READONLY_PERMISSION \}/, '建会话时落盘 plan');
});

test('终端换档：旧版 CLI 丢掉 --permission-mode 时报 flag-dropped 失败，记录退回原档，不报假成功', async () => {
  const sessions = new Map([['s2', { ...claudePty }]]);
  const resumeSession = async meta => {
    const mode = meta.launchOverrides.permissionMode;
    const fresh = { ...claudePty, permissionMode: mode, permissionModeDropped: mode };
    sessions.set('s2', fresh);
    return fresh;
  };
  const h = sessionHarness(sessions, { resumeSession });
  const r = await h.invoke({ sessionId: 's2', mode: 'acceptEdits' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'flag-dropped');
  assert.equal(r.mode, 'default');
  assert.equal(sessions.get('s2').permissionMode, 'default', '选择框保持原档');
  // 会话信息里记下被丢的档（Claude PTY 与 CodeAgent 两条启动路径都标）。
  const manager = fs.readFileSync(path.join(__dirname, '../core/session-manager.js'), 'utf8');
  assert.match(manager, /codeagentLaunch\?\.permissionModeDropped \|\| claudePtyLaunch\?\.permissionModeDropped/);
  assert.match(manager, /connectionNotice: connection\.notice, \.\.\.\(permissionModeDropped \? \{ permissionModeDropped \} : \{\}\)/);
});

test('IPC 收到 null / 非对象请求不抛错，按会话不存在答复', async () => {
  const h = sessionHarness(new Map());
  for (const bad of [null, undefined, 'x', 42]) {
    const r = await h.invoke(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'session-not-found');
  }
});

test('原型键不会摸到 Object.prototype：__proto__ 档、__proto__ 工具都按不支持答复', () => {
  const modes = require('../core/permission-modes');
  assert.equal(modes.normalize('claude', '__proto__'), null);
  assert.equal(typeof modes.unsupportedReason('claude', '__proto__'), 'string');
  assert.equal(modes.supportsSwitch('__proto__'), false);
  assert.deepEqual(modes.modesFor('constructor'), [modes.DEFAULT_MODE]);
  assert.equal(sw.checkRequest({ kind: '__proto__' }, 'bypassPermissions').ok, false);
});

test('远程 CodeAgent 会话不论卡片还是终端都灰掉', () => {
  assert.equal(sw.routeFor({ kind: 'codeagent', codeagentRemote: { host: 'x' } }).route, 'unsupported');
  assert.equal(sw.routeFor({ ...serveCard, codeagentRemote: { host: 'x' } }).route, 'unsupported');
});

test('旧 IPC claude-native:set-permission-mode：受约束会话拒、非白名单档拒，成功后写回会话信息并广播', async () => {
  const calls = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); return { permissionMode: mode }; } };
  const member = { ...claudeCard, id: 'm1', hubTeamMember: true };
  const crew = { ...claudeCard, id: 'c1', purpose: 'community-crew-task', permissionMode: 'plan' };
  const plain = { ...claudeCard, id: 'p1' };
  const h = promptHarness(new Map([['m1', member], ['c1', crew], ['p1', plain]]), { m1: native, c1: native, p1: native });
  for (const id of ['m1', 'c1']) assert.equal((await h.invoke({ sessionId: id, mode: 'bypassPermissions' })).ok, false, id);
  assert.equal((await h.invoke({ sessionId: 'p1', mode: 'auto' })).ok, false, 'Claude 不开放自动判断');
  assert.equal((await h.invoke({ sessionId: 'p1', mode: 'dontAsk' })).ok, false);
  assert.equal((await h.invoke(null)).ok, false, 'null 请求不抛错');
  assert.deepEqual(calls, [], '被拒的请求一次都没到引擎');
  const ok = await h.invoke({ sessionId: 'p1', mode: 'acceptEdits' });
  assert.equal(ok.ok, true);
  assert.deepEqual(calls, ['acceptEdits']);
  assert.deepEqual(h.meta, [{ id: 'p1', patch: { permissionMode: 'acceptEdits' } }]);
  assert.equal(h.sent.at(-1).channel, 'session-updated');
});

test('/permissions <档位> 斜杠命令走的就是上面这个已加核对的入口', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(renderer, /route\.action === 'set-mode'\) \{\s+const result = await ipcRenderer\.invoke\('claude-native:set-permission-mode'/);
});

test('受约束的结构化 Claude 会话：消息「/plan off」不放宽（不调引擎），「/plan」收紧照常', () => {
  const src = fs.readFileSync(path.join(__dirname, '../core/group-chat-watcher.js'), 'utf8');
  assert.ok(src.includes("if (/^\\/plan\\s+off\\s*$/i.test(String(prompt).trim())) {"));
  // 拆开写：整段 require 字面量会被公开版引用检查当成本测试文件自己的依赖。
  assert.ok(src.includes("('./session-permission-switch')" + '.guardReason(session,'));
});

test('恢复时启动覆盖改不了身份与守卫字段（来访、组队成员、群聊、PPT、自动运行）', () => {
  const src = fs.readFileSync(path.join(__dirname, '../main/ipc/resume-session-handlers.js'), 'utf8');
  for (const key of ['purpose', 'visitorAccess', 'hubTeamMember', 'memberGuard', 'teamId', 'meetingId', 'workspaceGuard', 'autonomous', 'featureAgent', 'pptGuard']) {
    assert.ok(src.includes(`'${key}'`), key);
  }
  assert.ok(src.includes('filter(([key]) => !PROTECTED_OVERRIDE_KEYS.has(key))'));
});

test('收起时程序放回文字（发送失败退回、撤回排队、恢复排队原文）临时展开这一个输入框', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.ok(renderer.includes('function revealCollapsedComposer(inputBox)'));
  assert.ok(renderer.includes('if (next) revealCollapsedComposer(el);'));
  assert.ok(renderer.includes('if (pieces.length) revealCollapsedComposer(inputBox);'));
});

test('CodeAgent 卡片：等连接期间接上了后台终端，换档再核一次并拒绝', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const fake = Object.create(CodeAgentServeSession.prototype);
  fake.options = { permissionMode: 'default' };
  fake.client = null;
  fake.terminal = null;
  fake.start = async () => { fake.client = { permissionMode: 'default' }; fake.terminal = {}; };
  await assert.rejects(fake.setPermissionMode('acceptEdits'), /后台终端/);
  assert.equal(fake.options.permissionMode, 'default');
});

test('终端换档重启后等 CLI 真正就绪才报成功；就绪了顺带标记，首句不再白等', async () => {
  const sessions = new Map([['s2', { ...claudePty }]]);
  const resumeSession = async meta => { const fresh = { ...claudePty, permissionMode: meta.launchOverrides.permissionMode }; sessions.set('s2', fresh); return fresh; };
  const waited = [];
  const h = sessionHarness(sessions, { resumeSession, ready: async (id, kind, ms) => { waited.push({ id, kind, ms }); return true; } });
  const r = await h.invoke({ sessionId: 's2', mode: 'bypassPermissions' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(waited.map(w => [w.id, w.kind]), [['s2', 'claude']], '按新进程等就绪');
});

test('终端换档重启后 CLI 迟迟没就绪（卡在提示框等）：报 not-ready 并说明去终端看，不报假成功', async () => {
  const sessions = new Map([['s2', { ...claudePty }]]);
  const resumeSession = async meta => { const fresh = { ...claudePty, permissionMode: meta.launchOverrides.permissionMode }; sessions.set('s2', fresh); return fresh; };
  const h = sessionHarness(sessions, { resumeSession, ready: async () => false });
  const r = await h.invoke({ sessionId: 's2', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'not-ready');
  assert.equal(r.mode, 'bypassPermissions', '档已经换了');
  assert.match(r.message, /完全放行/);
  assert.match(r.message, /终端/);
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.ok(chip.includes("} else if (!result?.retry && (result?.error === 'not-ready' || result?.error === 'exited')) {"), '终端会话：芯片按「已换档、待就绪 / 进程退出」提示，不说没有切换（Claude 卡片带 retry 走重试面板）');
  assert.ok(chip.includes("notify(result.message, 'warning');"));
});
