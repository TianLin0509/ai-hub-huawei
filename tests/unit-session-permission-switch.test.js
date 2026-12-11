'use strict';
// 会话进行中切权限档：各后端路径、实际下发、受约束会话不可放宽（core/session-permission-switch.js + session:set-permission-mode）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sw = require('../core/session-permission-switch');

const claudeCard = { id: 's1', kind: 'claude', runtimeBackend: 'claude-stream-json', permissionMode: 'default', nativeRuntime: { permissionMode: 'default' } };
const claudePty = { id: 's2', kind: 'claude', agentRuntime: 'pty', permissionMode: 'default', ccSessionId: 'c1' };
const serveCard = { id: 's3', kind: 'codeagent', runtimeBackend: 'acp', codeagentRunMode: 'serve', acpProfileId: 'codeagent-serve', permissionMode: 'default' };
const codeagentPty = { id: 's4', kind: 'codeagent', permissionMode: 'default' };
const codexPty = { id: 's5', kind: 'codex', agentRuntime: 'pty', permissionMode: 'default' };
const codexNative = { id: 's6', kind: 'codex', runtimeBackend: 'codex-app-server' };
const dshCard = { id: 's7', kind: 'deepseek-acp', runtimeBackend: 'acp', cardRunMode: 'card' };

test('各后端走哪条路：Claude 结构化当场切、CodeAgent 卡片下一条起、终端会话与 DSH 卡片按新档重启、原生 Codex 灰掉写原因', () => {
  assert.equal(sw.routeFor(claudeCard).route, 'live-claude');
  assert.equal(sw.routeFor(serveCard).route, 'live-serve');
  for (const s of [claudePty, codexPty]) assert.equal(sw.routeFor(s).route, 'restart', s.id);
  // CodeAgent 终端：CLI 续接沿用开会话时的权限（绿区 r4 实测），不提供中途换档，改为「用新权限新建会话」。
  assert.equal(sw.routeFor(codeagentPty).route, 'new-session');
  // DSH 卡片（Issue #1094）：权限档是宿主进程启动参数，按新档冷重启续接，见 tests/unit-dsh-card-permission-switch.test.js。
  assert.equal(sw.routeFor(dshCard).route, 'restart');
  for (const s of [codexNative]) {
    const r = sw.routeFor(s);
    assert.equal(r.route, 'unsupported', s.id);
    assert.match(r.reason, /新建/);
  }
  assert.equal(sw.routeFor({ kind: 'powershell' }).route, 'unsupported');
  // 引擎连接不在：不假装能切。
  assert.equal(sw.routeFor(claudeCard, { nativeClaude: false }).route, 'unsupported');
  assert.equal(sw.routeFor(serveCard, { serve: false }).route, 'unsupported');
});

test('只认这个工具支持的档：Claude 不开放自动判断、Codex 只有编辑前确认 / 完全放行', () => {
  assert.equal(sw.checkRequest(claudeCard, 'auto').ok, false);
  assert.equal(sw.checkRequest(codexPty, 'acceptEdits').ok, false);
  assert.equal(sw.checkRequest(codexPty, 'bypassPermissions').ok, true);
  assert.equal(sw.checkRequest(serveCard, 'auto').ok, true, 'CodeAgent 有自动判断');
  assert.equal(sw.checkRequest(claudeCard, 'rm -rf').ok, false);
  assert.deepEqual(sw.checkRequest(claudeCard, 'default'), { ok: true, unchanged: true, mode: 'default', route: 'live-claude' });
});

test('受约束会话一律不可切（更不可能放宽成 bypass）：组队成员、群聊、来访只读、PPT 页、助理、自动运行、旁观', () => {
  const guarded = [
    { kind: 'codeagent', purpose: 'teammate-visitor', visitorAccess: 'readonly', permissionMode: 'plan' },
    { kind: 'claude', hubTeamMember: true },
    { kind: 'claude', memberGuard: true },
    { kind: 'codex', teamId: 't1' },
    { kind: 'claude', meetingId: 'm1' },
    { kind: 'codeagent', featureAgent: 'ppt' },
    { kind: 'codeagent', pptGuard: true },
    { kind: 'codeagent', purpose: 'hub-assistant' },
    { kind: 'claude', autonomous: true },
    { kind: 'claude', runtimeBackend: 'claude-stream-json', nativeSharedControl: { role: 'viewer' } },
  ];
  for (const s of guarded) {
    const r = sw.checkRequest(s, 'bypassPermissions');
    assert.equal(r.ok, false, JSON.stringify(s));
    assert.equal(r.error, 'guarded');
    const menu = sw.menuFor(s);
    assert.equal(menu.enabled, false);
    assert.ok(menu.reason);
  }
  // 主进程按会话 id 认组队成员（会话字段上没有标记时）。
  assert.equal(sw.checkRequest(claudePty, 'bypassPermissions', { isMember: () => true }).error, 'guarded');
});

test('菜单：五档全列、当前档打勾、不支持的灰掉；bypass 标出英文词', () => {
  const menu = sw.menuFor(codexPty);
  assert.equal(menu.options.length, 5);
  assert.deepEqual(menu.options.filter(o => o.supported).map(o => o.id), ['default', 'bypassPermissions']);
  assert.equal(menu.options.find(o => o.current).id, 'default');
  assert.match(menu.options.find(o => o.id === 'bypassPermissions').label, /完全放行（bypass）/);
  assert.match(menu.note, /重启/);
  assert.equal(sw.currentMode(claudeCard), 'default');
  assert.equal(sw.currentMode({ kind: 'claude', runtimeBackend: 'claude-stream-json', permissionMode: 'default', nativeRuntime: { permissionMode: 'plan' } }), 'plan', '结构化以引擎回报为准');
  assert.equal(sw.currentMode({ kind: 'claude' }), 'bypassPermissions', '没记过 = 主进程缺省完全放行');
});

// ---- 主进程 IPC：实际下发 ----
function harness(sessions, extra = {}) {
  const handlers = new Map();
  const sent = [];
  const meta = [];
  const manager = new Proxy({
    getSession: id => sessions.get(id) || null,
    getNativeClaude: id => extra.nativeClaude?.[id] || null,
    getNativeSession: id => extra.native?.[id] || null,
    updateSessionMeta: (id, patch) => { meta.push({ id, patch }); const s = sessions.get(id); if (!s) return null; Object.assign(s, patch); return { ...s }; },
    isChannelManaged: () => false,
    suspendSession: id => { extra.suspended?.push(id); sessions.delete(id); return { ok: true }; },
    on() {}, emit() {},
  }, { get: (t, k) => (k in t ? t[k] : (() => undefined)) });
  require('../main/ipc/session-handlers').registerSessionIpc({ handle: (ch, fn) => handlers.set(ch, fn), on() {} }, {
    sessionManager: manager, sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
    resumeSession: extra.resumeSession, permissionRestartReady: extra.ready || (async () => true), permissionRestartReadyMs: 50,
  });
  return { invoke: req => handlers.get('session:set-permission-mode')(null, req), sent, meta };
}

test('Claude 结构化：经引擎控制帧切档，引擎确认后记进会话信息（休眠恢复不退回启动档）', async () => {
  const s = { ...claudeCard };
  const calls = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); return { permissionMode: mode }; } };
  const h = harness(new Map([['s1', s]]), { nativeClaude: { s1: native } });
  const r = await h.invoke({ sessionId: 's1', mode: 'acceptEdits' });
  assert.deepEqual(r, { ok: true, mode: 'acceptEdits', route: 'live-claude', appliesOn: 'now' });
  assert.deepEqual(calls, ['acceptEdits']);
  assert.deepEqual(h.meta, [{ id: 's1', patch: { permissionMode: 'acceptEdits' } }]);
  assert.equal(h.sent.at(-1).channel, 'session-updated');
  // 引擎拒绝：报失败、不改记录。
  native.setPermissionMode = async () => { throw new Error('请等当前任务结束并核对提交状态后再切换工作方式'); };
  const bad = await h.invoke({ sessionId: 's1', mode: 'plan' });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /当前任务结束/);
  assert.equal(h.meta.length, 1);
});

test('CodeAgent 卡片：改连接上随每条消息发的 permission_mode，下一条起生效', async () => {
  const s = { ...serveCard };
  const native = { setPermissionMode: async mode => ({ permissionMode: mode, appliesOn: 'next-turn' }) };
  const h = harness(new Map([['s3', s]]), { native: { s3: native } });
  const r = await h.invoke({ sessionId: 's3', mode: 'auto' });
  assert.equal(r.ok, true);
  assert.equal(r.appliesOn, 'next-turn');
  assert.equal(s.permissionMode, 'auto');
});

test('终端会话：按新档休眠后恢复，恢复出的新进程带着新档才报成功', async () => {
  const sessions = new Map([['s2', { ...claudePty }]]);
  const resumed = [];
  const resumeSession = async meta => { resumed.push(meta); const fresh = { ...claudePty, permissionMode: meta.launchOverrides?.permissionMode || meta.permissionMode }; sessions.set('s2', fresh); return fresh; };
  const h = harness(sessions, { resumeSession, suspended: [] });
  const r = await h.invoke({ sessionId: 's2', mode: 'bypassPermissions' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.route, 'restart');
  assert.equal(resumed[0].launchOverrides.permissionMode, 'bypassPermissions');
  assert.equal(sessions.get('s2').permissionMode, 'bypassPermissions');
});

test('终端会话：恢复出的进程没带上新档就报失败，不假装切了', async () => {
  const sessions = new Map([['s2', { ...claudePty }]]);
  const resumeSession = async () => { const fresh = { ...claudePty }; sessions.set('s2', fresh); return fresh; };
  const h = harness(sessions, { resumeSession, suspended: [] });
  const r = await h.invoke({ sessionId: 's2', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'restart-mismatch');
});

test('主进程再拦一次：来访只读、组队成员发来的 bypass 请求直接拒绝，引擎一次都不调', async () => {
  const calls = [];
  const native = { setPermissionMode: async mode => { calls.push(mode); return { permissionMode: mode }; } };
  const visitor = { ...claudeCard, id: 'v1', purpose: 'teammate-visitor', visitorAccess: 'readonly' };
  const member = { ...claudeCard, id: 'm1', hubTeamMember: true };
  const h = harness(new Map([['v1', visitor], ['m1', member]]), { nativeClaude: { v1: native, m1: native } });
  for (const id of ['v1', 'm1']) {
    const r = await h.invoke({ sessionId: id, mode: 'bypassPermissions' });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'guarded');
  }
  assert.deepEqual(calls, []);
  assert.equal(h.meta.length, 0);
});

test('AI 正在回答时终端会话不重启（不打断这一轮）', async () => {
  const sessions = new Map([['s2', { ...claudePty, status: 'running' }]]);
  const h = harness(sessions, { resumeSession: async () => { throw new Error('不该重启'); } });
  const r = await h.invoke({ sessionId: 's2', mode: 'bypassPermissions' });
  assert.equal(r.ok, false);
  assert.match(r.message, /正在回答/);
});

test('CodeAgent serve 会话对象：换档改连接上的 permission_mode；后台终端开着时拒绝', async () => {
  const { CodeAgentServeSession } = require('../core/codeagent-serve-session');
  const fake = Object.create(CodeAgentServeSession.prototype);
  fake.options = { permissionMode: 'default' };
  fake.client = { permissionMode: 'default' };
  fake.terminal = null;
  const r = await fake.setPermissionMode('acceptEdits');
  assert.deepEqual(r, { permissionMode: 'acceptEdits', appliesOn: 'next-turn' });
  assert.equal(fake.client.permissionMode, 'acceptEdits');
  assert.equal(fake.options.permissionMode, 'acceptEdits', '重建连接、接终端时沿用新档');
  await assert.rejects(fake.setPermissionMode('dontAsk'), /没有这一档/);
  fake.terminal = {};
  await assert.rejects(fake.setPermissionMode('plan'), /后台终端/);
  // 每条消息都带 permission_mode（serve 按消息执行）。
  const client = fs.readFileSync(path.join(__dirname, '../core/codeagent-serve-client.js'), 'utf8');
  assert.match(client, /permission_mode: this\.permissionMode/);
});

test('输入框挂了权限选择框，紧挨模型选择框；选择框只在后端确认后显示新档', () => {
  const renderer = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
  assert.match(renderer, /mountPermissionChip\(\{ composer, tuningControls, before: thinkingChip,/);
  assert.match(renderer, /permissionChip\.update\(\);/);
  const chip = fs.readFileSync(path.join(__dirname, '../renderer/composer-permission.js'), 'utf8');
  assert.match(chip, /session:set-permission-mode/);
  assert.match(chip, /切换中…/);
});

test('档位改名（12-10）：老会话标题里的旧档名后缀也认得出来并换成新名，不叠加', () => {
  assert.equal(sw.titleWithMode('重构登录页 · 完全放开', 'plan'), '重构登录页 · 只读');
  assert.equal(sw.titleWithMode('重构登录页 · 只讨论不改', 'bypassPermissions'), '重构登录页 · 完全放行');
  assert.equal(sw.titleWithMode('重构登录页 · 每步确认', 'acceptEdits'), '重构登录页 · 自动编辑');
  assert.equal(sw.titleWithMode('重构登录页 · 自动改文件', 'default'), '重构登录页 · 编辑前确认');
});
